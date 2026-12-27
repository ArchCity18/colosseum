import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { logServerEvent, reportServerError } from "@/lib/observability";
import { tokenComparison } from "@/lib/document-markdown";
import { extractPdfMarkdown } from "@/lib/pdf-markdown-server";

export const runtime = "nodejs";
export const maxDuration = 60;

const bucket = "colosseum-textbooks";
const maxPdfBytes = 50 * 1024 * 1024;

const requestSchema = z.object({
  storagePath: z.string().min(3).max(512),
});

/**
 * Digital PDF -> canonical markdown, extracted locally on the server.
 *
 * No AI credit: no model is called. The PDF never leaves Colosseum's
 * server for this step (privacy boundary intact), the original stays
 * in the private library, and the client stores the returned markdown
 * in synced documentMeta where the student can view/edit/correct it.
 * Scanned or garbled PDFs return low confidence + quality reasons;
 * generation then falls back to the Gemini PDF route as before.
 */
export async function POST(request: NextRequest) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request couldn’t be verified. Refresh and try again." }, { status: 403 });
  }
  const supabase = await createClient(request);
  if (!supabase) return NextResponse.json({ error: "Sign-in service is not configured." }, { status: 503 });
  const { data: authData, error: authError } = await supabase.auth.getUser();
  if (authError || !authData.user) return NextResponse.json({ error: "Please sign in again to convert this PDF." }, { status: 401 });
  if (requestBearerNeedsMfa(request, authData.user)) {
    return NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 });
  }
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 8 * 1024) return NextResponse.json({ error: "That request is too large." }, { status: 413 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "The saved PDF couldn’t be found. Choose it again and retry." }, { status: 400 });
  }
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Choose a saved textbook PDF to continue." }, { status: 400 });

  const storagePath = parsed.data.storagePath;
  const userFolder = `${authData.user.id}/`;
  const storedName = storagePath.startsWith(userFolder) ? storagePath.slice(userFolder.length) : "";
  if (!storedName || storedName.includes("/") || !/^[A-Za-z0-9._-]+\.pdf$/i.test(storedName)) {
    return NextResponse.json({ error: "That PDF isn’t in your private library." }, { status: 403 });
  }

  const { data: pdf, error: downloadError } = await supabase.storage.from(bucket).download(storagePath);
  if (downloadError || !pdf) {
    void reportServerError("document_markdown.download_failed", downloadError, { route: "/api/document-markdown" });
    return NextResponse.json({ error: "Couldn’t read that saved PDF. Check that it still exists, then try again." }, { status: 404 });
  }
  if (pdf.size === 0 || pdf.size > maxPdfBytes) {
    return NextResponse.json({ error: "That saved PDF is empty or over the 50 MB limit." }, { status: 413 });
  }
  const pdfBytes = new Uint8Array(await pdf.arrayBuffer());
  if (new TextDecoder().decode(pdfBytes.subarray(0, 5)) !== "%PDF-") {
    return NextResponse.json({ error: "That saved file doesn’t look like a valid PDF." }, { status: 400 });
  }

  try {
    const extraction = extractPdfMarkdown(pdfBytes);
    const comparison = tokenComparison(extraction.markdown, extraction.documentMarkdown.sourceTokenEstimate);
    logServerEvent("info", "document_markdown.extracted", {
      route: "/api/document-markdown",
      pages: extraction.pages,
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
    return NextResponse.json(
      { error: "That PDF couldn’t be converted to markdown. Generation can still use the original PDF." },
      { status: 502 },
    );
  }
}
