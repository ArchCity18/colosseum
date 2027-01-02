import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { logServerEvent, reportServerError } from "@/lib/observability";
import { tokenComparison } from "@/lib/document-markdown";
import { OfficeFormatError } from "@/lib/office-markdown-server";
import {
  extractOfficeMarkdownIsolated, extractPdfMarkdownIsolated, ParserIsolationError,
} from "@/lib/parser-isolation-server";
import { parseStoredDocumentPath } from "@/lib/document-generation-server";
import { DocumentBudgetError } from "@/lib/extraction-budget-server";
import {
  API_BODY_CAPS, API_ROUTE_BUDGETS_MS, ExtractionBusyError, bodyTooLargeBody,
  createRouteDeadline, deadlineFailureBody, documentExtractionGate,
  extractionBusyBody, readJsonBody, type RouteDeadline,
} from "@/lib/api-reliability";

export const runtime = "nodejs";
export const maxDuration = 60;

const bucket = "colosseum-textbooks";
const maxDocumentBytes = 50 * 1024 * 1024;

const requestSchema = z.object({
  storagePath: z.string().min(3).max(512),
});

/**
 * Digital PDF / PPTX / XLSX -> canonical markdown, extracted locally.
 *
 * No AI credit: no model is called. The PDF never leaves Colosseum's
 * server for this step (privacy boundary intact), the original stays
 * in the private library, and the client stores the returned markdown
 * in synced documentMeta where the student can view/edit/correct it.
 * Scanned or garbled PDFs return low confidence + quality reasons;
 * generation then falls back to the Gemini PDF route as before.
 */
async function handlePost(request: NextRequest, deadline: RouteDeadline) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request couldn’t be verified. Refresh and try again." }, { status: 403 });
  }
  const supabase = await createClient(request);
  if (!supabase) return NextResponse.json({ error: "Sign-in service is not configured." }, { status: 503 });
  const { data: authData, error: authError } = await supabase.auth.getUser();
  if (authError || !authData.user) return NextResponse.json({ error: "Please sign in again to convert this document." }, { status: 401 });
  if (requestBearerNeedsMfa(request, authData.user)) {
    return NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 });
  }
  const read = await readJsonBody(request, API_BODY_CAPS.documentMarkdown, deadline.signal);
  if (!read.ok) {
    if (read.kind === "too_large") {
      return NextResponse.json(bodyTooLargeBody("That request is too large.", read.maxBytes), { status: 413 });
    }
    return NextResponse.json({ error: "The saved document couldn’t be found. Choose it again and retry." }, { status: 400 });
  }
  const body: unknown = read.value;
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Choose a saved document (PDF, PPTX or XLSX) to continue." }, { status: 400 });

  const storagePath = parsed.data.storagePath;
  const stored = parseStoredDocumentPath(storagePath, authData.user.id);
  if (!stored) {
    return NextResponse.json({ error: "That document isn’t in your private library." }, { status: 403 });
  }

  // Bound aggregate extraction resources BEFORE downloading up to
  // 50 MiB: global concurrency + finite queue + per-user throttle
  // on this free (no-credit) route. See ExtractionGate.
  let release: () => void;
  try {
    release = await documentExtractionGate().acquire(authData.user.id, deadline.signal, { throttle: true });
  } catch (error) {
    if (error instanceof ExtractionBusyError) {
      return NextResponse.json(extractionBusyBody(error), {
        status: error.status,
        headers: { "Retry-After": String(error.retryAfterSeconds) },
      });
    }
    const failure = deadlineFailureBody(deadline, "No credits were charged.");
    return NextResponse.json(failure.body, { status: failure.status });
  }
  try {
    return await extractStoredDocument(supabase, storagePath, stored, deadline);
  } finally {
    release();
  }
}

async function extractStoredDocument(
  supabase: NonNullable<Awaited<ReturnType<typeof createClient>>>,
  storagePath: string,
  stored: NonNullable<ReturnType<typeof parseStoredDocumentPath>>,
  deadline: RouteDeadline,
) {
  const { data: file, error: downloadError } = await supabase.storage.from(bucket).download(storagePath);
  if (downloadError || !file) {
    void reportServerError("document_markdown.download_failed", downloadError, { route: "/api/document-markdown" });
    return NextResponse.json({ error: "Couldn’t read that saved document. Check that it still exists, then try again." }, { status: 404 });
  }
  if (file.size === 0 || file.size > maxDocumentBytes) {
    return NextResponse.json({ error: "That saved document is empty or over the 50 MB limit." }, { status: 413 });
  }
  if (deadline.signal.aborted) {
    const failure = deadlineFailureBody(deadline, "No credits were charged.");
    return NextResponse.json(failure.body, { status: failure.status });
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (stored.kind === "pdf" && new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-") {
    return NextResponse.json({ error: "That saved file doesn’t look like a valid PDF." }, { status: 400 });
  }

  try {
    // Red-team Stage B: parsing runs in a killable worker thread
    // (hard timeout + heap cap), never on the request thread. The
    // budget/timeout never exceed what is left of the route deadline.
    const budgetMs = Math.max(1_000, Math.min(15_000, deadline.remainingMs()));
    const options = { budget: { maxMs: budgetMs }, timeoutMs: budgetMs + 2_000, signal: deadline.signal };
    const extraction = stored.kind === "pdf"
      ? await extractPdfMarkdownIsolated(bytes, options)
      : await extractOfficeMarkdownIsolated(stored.kind, bytes, options);
    const comparison = tokenComparison(extraction.markdown, extraction.documentMarkdown.sourceTokenEstimate);
    logServerEvent("info", "document_markdown.extracted", {
      route: "/api/document-markdown",
      pages: "pages" in extraction ? extraction.pages : extraction.units,
      kind: stored.kind,
      chars: extraction.markdown.length,
      confidence: extraction.confidence,
      qualityOk: extraction.quality.ok,
    });
    return NextResponse.json(
      {
        documentMarkdown: extraction.documentMarkdown,
        quality: extraction.quality,
        tokenComparison: comparison,
        creditsCharged: 0,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    void reportServerError("document_markdown.failed", error, { route: "/api/document-markdown" });
    if (deadline.signal.aborted) {
      const failure = deadlineFailureBody(deadline, "No credits were charged.");
      return NextResponse.json(failure.body, { status: failure.status });
    }
    if (error instanceof OfficeFormatError) {
      return NextResponse.json({ error: error.userMessage }, { status: 400 });
    }
    if (error instanceof DocumentBudgetError) {
      return NextResponse.json({ error: error.userMessage, code: error.code }, { status: 413 });
    }
    if (error instanceof ParserIsolationError) {
      return NextResponse.json({ error: error.userMessage, code: error.code }, { status: error.status });
    }
    return NextResponse.json(
      { error: stored.kind === "pdf"
        ? "That PDF couldn’t be converted to markdown. Generation can still use the original PDF."
        : "That document couldn’t be converted to markdown. Check the file opens in PowerPoint/Excel, then try again." },
      { status: 502 },
    );
  }
}

export async function POST(request: NextRequest) {
  const deadline = createRouteDeadline(request.signal, API_ROUTE_BUDGETS_MS.documentMarkdown);
  try {
    return await handlePost(request, deadline);
  } finally {
    deadline.dispose();
  }
}
