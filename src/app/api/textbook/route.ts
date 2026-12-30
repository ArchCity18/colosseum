import { GoogleGenAI } from "@google/genai";
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { z } from "zod";
import { consumeAiRequestUnits, refundAiRequestUnits } from "@/lib/ai-rate-limit";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { logServerEvent, reportServerError } from "@/lib/observability";
import { MAX_DOCUMENT_MARKDOWN_CHARS } from "@/lib/document-markdown";
import { accountCreditLimitBody, providerRateLimitBody } from "@/lib/ai-credits";
import { documentSizeError, generationSource, parseStoredDocumentPath } from "@/lib/document-generation-server";
import { withModelFallback } from "@/lib/gemini";
import { isProgrammeId, type ProgrammeSelection } from "@/lib/programme";
import {
  buildTextbookPrompt,
  chapterWordCount,
  fitsTextbookStorage,
  resolveTextbookPlan,
  textbookPlanForPages,
  TEXTBOOK_CREDIT_COST,
  textbookOutputSchema,
  textbookSchemaFor,
} from "@/lib/textbook";

export const runtime = "nodejs";
export const maxDuration = 120;

const bucket = "colosseum-textbooks";
const timeoutMs = 120_000;

const requestSchema = z.object({
  storagePath: z.string().min(3).max(512),
  /** Canonical markdown; quality-gated, PDF route is the fallback. */
  markdown: z.string().max(MAX_DOCUMENT_MARKDOWN_CHARS).optional(),
  markdownConfidence: z.number().min(0).max(1).optional(),
  programme: z.object({
    id: z.string().refine(isProgrammeId),
    customLabel: z.string().trim().max(120).optional(),
  }).optional(),
});

function statusOf(error: unknown) {
  return error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : null;
}

/**
 * Textbook Mode: PDF -> structured textbook chapter.
 *
 * Separate route from /api/study-set (not a mode flag) because the output
 * shape, credit cost, token budget, and failure modes all differ; sharing
 * one route would tangle two schemas and two charging rules.
 *
 * Gemini only: the PDF never goes to Groq/Qwen (privacy boundary).
 * Credits: TEXTBOOK_CREDIT_COST (2) against textbook_pdf quota, charged
 * atomically up front (migration 0021, all-or-nothing) and refunded
 * down to 1 if generation fails, so a failed chapter still costs 1,
 * not 2, and a student with 1 credit left is refused before any
 * generation instead of getting a chapter at half price. On the
 * pre-0021 staged fallback the second credit is charged after a
 * valid chapter exists, exactly as before.
 */
export async function POST(request: NextRequest) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request couldn’t be verified. Refresh and try again." }, { status: 403 });
  }
  const supabase = await createClient(request);
  if (!supabase) return NextResponse.json({ error: "Sign-in service is not configured." }, { status: 503 });
  const { data: authData, error: authError } = await supabase.auth.getUser();
  if (authError || !authData.user) return NextResponse.json({ error: "Please sign in again to create a textbook chapter." }, { status: 401 });

  if (requestBearerNeedsMfa(request, authData.user)) {
    return NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 });
  }

  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > MAX_DOCUMENT_MARKDOWN_CHARS + 16 * 1024) return NextResponse.json({ error: "That request is too large." }, { status: 413 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "The saved document couldn’t be found. Choose it again and retry." }, { status: 400 });
  }
  const parsedRequest = requestSchema.safeParse(body);
  if (!parsedRequest.success) return NextResponse.json({ error: "Choose a saved document (PDF, PPTX or XLSX) to continue." }, { status: 400 });

  const storagePath = parsedRequest.data.storagePath;
  const programme: ProgrammeSelection | null = parsedRequest.data.programme
    ? { id: parsedRequest.data.programme.id as ProgrammeSelection["id"], customLabel: parsedRequest.data.programme.customLabel }
    : null;
  const stored = parseStoredDocumentPath(storagePath, authData.user.id);
  if (!stored) {
    return NextResponse.json({ error: "That document isn’t in your private library." }, { status: 403 });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return NextResponse.json({ error: "The study assistant is not configured yet." }, { status: 503 });

  const { data: file, error: downloadError } = await supabase.storage.from(bucket).download(storagePath);
  if (downloadError || !file) {
    void reportServerError("textbook.download_failed", downloadError, { route: "/api/textbook" });
    return NextResponse.json({ error: "Couldn’t read that saved document. Check that it still exists, then try again." }, { status: 404 });
  }
  const sizeError = documentSizeError(file.size, stored.kind);
  if (sizeError) return NextResponse.json({ error: sizeError }, { status: 413 });
  const fileBuffer = await file.arrayBuffer();
  const fileBytes = new Uint8Array(fileBuffer);
  const pdfPlan = stored.kind === "pdf" ? resolveTextbookPlan(fileBytes) : null;
  const source = generationSource({
    kind: stored.kind,
    bytes: fileBytes,
    clientMarkdown: parsedRequest.data.markdown,
    clientConfidence: parsedRequest.data.markdownConfidence,
    pdfUnits: pdfPlan?.pages,
    pdfUnitsEstimated: pdfPlan?.pagesEstimated,
  });
  if (!source.ok) return NextResponse.json({ error: source.error }, { status: source.status });
  const plan = stored.kind === "pdf" && pdfPlan ? pdfPlan : textbookPlanForPages(source.units, source.unitsEstimated);

  // Atomic charge, only after the document is known valid and (for
  // Office files) its markdown passed the quality gate.
  const charge = await consumeAiRequestUnits(supabase, "textbook_pdf", TEXTBOOK_CREDIT_COST);
  if (charge.result === "unavailable") return NextResponse.json({ error: "Document study tools are temporarily unavailable. Please try again shortly." }, { status: 503 });
  if (charge.result === "limited") return NextResponse.json(accountCreditLimitBody("document credits"), { status: 429 });
  let creditsCharged = charge.charged;
  // Every failure path below refunds down to the 1-credit gate price
  // and reports only what actually landed.
  const refundDownToGate = async () => {
    if (creditsCharged > 1) {
      creditsCharged -= await refundAiRequestUnits(
        supabase, "textbook_pdf", creditsCharged - 1, charge.reservationId
      );
    }
  };

  const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: timeoutMs } });
  let remoteFileName: string | undefined;
  const markdownInput = source.markdown ?? "";
  const useMarkdown = Boolean(source.markdown);
  try {
    if (useMarkdown) {
      logServerEvent("info", "textbook.from_markdown", { route: "/api/textbook", chars: markdownInput.length });
      const interaction = await withModelFallback((model) => ai.interactions.create({
        model,
        store: false,
        system_instruction: buildTextbookPrompt(plan, programme),
        generation_config: { max_output_tokens: plan.maxOutputTokens },
        response_format: { type: "text", mime_type: "application/json", schema: textbookOutputSchema },
        input: [
          { type: "text", text: `Rewrite this canonical markdown of the student's saved document as a structured textbook chapter. Use a clear title based on the document and do not assume a school or grading scheme.\n\n${markdownInput}` },
        ],
      }, { timeout: timeoutMs, maxRetries: 0 }));
      let output: unknown;
      try { output = JSON.parse(interaction.output_text || ""); } catch {
        await refundDownToGate();
        return NextResponse.json({ error: "The chapter couldn’t be formatted this time. Try the PDF again." }, { status: 502 });
      }
      const parsedChapter = textbookSchemaFor(plan).safeParse(output);
      if (!parsedChapter.success) {
        await refundDownToGate();
        return NextResponse.json({ error: "The chapter came back incomplete. Retry with a different PDF or a shorter chapter." }, { status: 502 });
      }
      const chapter = parsedChapter.data;
      if (!fitsTextbookStorage(chapter)) {
        await refundDownToGate();
        return NextResponse.json({ error: "That chapter came back too large to save in this browser. Try a shorter PDF." }, { status: 502 });
      }
      while (creditsCharged < TEXTBOOK_CREDIT_COST) {
        const extra = await consumeAiRequestUnits(supabase, "textbook_pdf", 1);
        if (extra.result !== "allowed") break;
        creditsCharged += extra.charged;
      }
      return NextResponse.json(
        {
          chapter,
          generatedFrom: "markdown",
          documentKind: stored.kind,
          unitKind: source.unitKind,
          warnings: source.warnings,
          sizing: {
            pages: plan.pages,
            pagesEstimated: plan.pagesEstimated,
            sections: chapter.sections.length,
            words: chapterWordCount(chapter),
            capped: plan.pages > 60,
          },
          creditsCharged,
        },
        { headers: { "Cache-Control": "private, no-store" } }
      );
    }
    let remoteFile = await ai.files.upload({
      file: new Blob([fileBuffer], { type: "application/pdf" }),
      config: { mimeType: "application/pdf", displayName: "Colosseum textbook PDF" },
    });
    remoteFileName = remoteFile.name;
    if (!remoteFileName || !remoteFile.uri) throw new Error("Gemini file upload did not return a usable file.");
    const processingDeadline = Date.now() + timeoutMs;
    while (remoteFile.state === "PROCESSING" && Date.now() < processingDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      remoteFile = await ai.files.get({ name: remoteFileName });
    }
    if (remoteFile.state !== "ACTIVE") {
      await refundDownToGate();
      return NextResponse.json({ error: "Gemini couldn’t prepare that PDF. Try again or choose a shorter chapter." }, { status: 422 });
    }

    const interaction = await withModelFallback((model) => ai.interactions.create({
      model,
      store: false,
      system_instruction: buildTextbookPrompt(plan, programme),
      generation_config: { max_output_tokens: plan.maxOutputTokens },
      response_format: { type: "text", mime_type: "application/json", schema: textbookOutputSchema },
      input: [
        { type: "text", text: "Rewrite this saved document as a structured textbook chapter. Use a clear title based on the document and do not assume a school or grading scheme." },
        { type: "document", uri: remoteFile.uri, mime_type: "application/pdf" },
      ],
    }, { timeout: timeoutMs, maxRetries: 0 }));

    let output: unknown;
    try {
      output = JSON.parse(interaction.output_text || "");
    } catch {
      await refundDownToGate();
      return NextResponse.json({ error: "The chapter couldn’t be formatted this time. Try the PDF again." }, { status: 502 });
    }
    const parsedChapter = textbookSchemaFor(plan).safeParse(output);
    if (!parsedChapter.success) {
      await refundDownToGate();
      return NextResponse.json({ error: "The chapter came back incomplete. Retry with a different PDF or a shorter chapter." }, { status: 502 });
    }
    const chapter = parsedChapter.data;
    if (!fitsTextbookStorage(chapter)) {
      await refundDownToGate();
      return NextResponse.json({ error: "That chapter came back too large to save in this browser. Try a shorter PDF." }, { status: 502 });
    }

    // Atomic charge already paid in full. Only the pre-0021 staged
    // fallback may still owe the second credit; charge it now that a
    // valid chapter exists, and if the student is at the cap deliver
    // the chapter and say what was charged — never withhold finished
    // work over the staged-charge race.
    while (creditsCharged < TEXTBOOK_CREDIT_COST) {
      const extra = await consumeAiRequestUnits(supabase, "textbook_pdf", 1);
      if (extra.result !== "allowed") break;
      creditsCharged += extra.charged;
    }

    return NextResponse.json(
      {
        chapter,
        generatedFrom: "pdf",
        documentKind: stored.kind,
        unitKind: source.unitKind,
        sizing: {
          pages: plan.pages,
          pagesEstimated: plan.pagesEstimated,
          sections: chapter.sections.length,
          words: chapterWordCount(chapter),
          capped: plan.pages > 60,
        },
        creditsCharged,
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error) {
    await refundDownToGate();
    const status = statusOf(error);
    void reportServerError("textbook.failed", error, { route: "/api/textbook", status });
    if (status === 429) {
      // refundDownToGate above already ran; report only what stands.
      return NextResponse.json(
        {
          ...providerRateLimitBody(
            creditsCharged <= 1
              ? "The chapter was refunded down to the 1-credit gate, so 1 document credit stands for this attempt."
              : `${creditsCharged} document credits stand for this attempt.`),
          creditsCharged,
        },
        { status: 429 });
    }
    if (status === 503) return NextResponse.json({ error: "Gemini is busy right now. Please try again in a minute." }, { status: 503 });
    if (status === 504 || error instanceof Error && error.name === "TimeoutError") return NextResponse.json({ error: "This PDF took longer than expected. Try a shorter chapter or retry in a moment." }, { status: 504 });
    return NextResponse.json({ error: "The PDF couldn’t be turned into a textbook chapter right now. Please try again." }, { status: 502 });
  } finally {
    if (remoteFileName) {
      try {
        await ai.files.delete({ name: remoteFileName });
      } catch (error) {
        void reportServerError("textbook.cleanup_failed", error, { route: "/api/textbook", status: statusOf(error) });
      }
    }
  }
}
