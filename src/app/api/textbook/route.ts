import { GoogleGenAI } from "@google/genai";
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { z } from "zod";
import { consumeAiRequestUnits, refundAiRequestUnits } from "@/lib/ai-rate-limit";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { logServerEvent, reportServerError } from "@/lib/observability";
import { markdownQuality, MAX_DOCUMENT_MARKDOWN_CHARS } from "@/lib/document-markdown";
import { withModelFallback } from "@/lib/gemini";
import { isProgrammeId, type ProgrammeSelection } from "@/lib/programme";
import {
  buildTextbookPrompt,
  chapterWordCount,
  fitsTextbookStorage,
  resolveTextbookPlan,
  TEXTBOOK_CREDIT_COST,
  textbookOutputSchema,
  textbookSchemaFor,
} from "@/lib/textbook";

export const runtime = "nodejs";
export const maxDuration = 120;

const bucket = "colosseum-textbooks";
const maxPdfBytes = 50 * 1024 * 1024;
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
    return NextResponse.json({ error: "The saved PDF couldn’t be found. Choose it again and retry." }, { status: 400 });
  }
  const parsedRequest = requestSchema.safeParse(body);
  if (!parsedRequest.success) return NextResponse.json({ error: "Choose a saved textbook PDF to continue." }, { status: 400 });

  const storagePath = parsedRequest.data.storagePath;
  const programme: ProgrammeSelection | null = parsedRequest.data.programme
    ? { id: parsedRequest.data.programme.id as ProgrammeSelection["id"], customLabel: parsedRequest.data.programme.customLabel }
    : null;
  const userFolder = `${authData.user.id}/`;
  const storedName = storagePath.startsWith(userFolder) ? storagePath.slice(userFolder.length) : "";
  if (!storedName || storedName.includes("/") || !/^[A-Za-z0-9._-]+\.pdf$/i.test(storedName)) {
    return NextResponse.json({ error: "That PDF isn’t in your private library." }, { status: 403 });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return NextResponse.json({ error: "The study assistant is not configured yet." }, { status: 503 });

  const { data: pdf, error: downloadError } = await supabase.storage.from(bucket).download(storagePath);
  if (downloadError || !pdf) {
    void reportServerError("textbook.download_failed", downloadError, { route: "/api/textbook" });
    return NextResponse.json({ error: "Couldn’t read that saved PDF. Check that it still exists, then try again." }, { status: 404 });
  }
  if (pdf.size === 0 || pdf.size > maxPdfBytes) {
    return NextResponse.json({ error: "That saved PDF is empty or over the 50 MB limit." }, { status: 413 });
  }
  const pdfBuffer = await pdf.arrayBuffer();
  const pdfBytes = new Uint8Array(pdfBuffer);
  if (new TextDecoder().decode(pdfBytes.subarray(0, 5)) !== "%PDF-") {
    return NextResponse.json({ error: "That saved file doesn’t look like a valid PDF." }, { status: 400 });
  }

  const plan = resolveTextbookPlan(pdfBytes);

  // Atomic charge, only after the PDF is known valid.
  const charge = await consumeAiRequestUnits(supabase, "textbook_pdf", TEXTBOOK_CREDIT_COST);
  if (charge.result === "unavailable") return NextResponse.json({ error: "PDF study tools are temporarily unavailable. Please try again shortly." }, { status: 503 });
  if (charge.result === "limited") return NextResponse.json({ error: "You’ve reached the PDF study tool’s hourly limit. Please try again later." }, { status: 429 });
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
  const markdownInput = parsedRequest.data.markdown?.trim() ?? "";
  const useMarkdown = markdownInput
    ? markdownQuality(markdownInput, parsedRequest.data.markdownConfidence ?? 0).ok
    : false;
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
          { type: "text", text: `Rewrite this canonical markdown of the student's saved textbook PDF as a structured textbook chapter. Use a clear title based on the document and do not assume a school or grading scheme.\n\n${markdownInput}` },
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
      file: new Blob([pdfBuffer], { type: "application/pdf" }),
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
        { type: "text", text: "Rewrite this saved textbook PDF as a structured textbook chapter. Use a clear title based on the document and do not assume a school or grading scheme." },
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
    if (status === 429) return NextResponse.json({ error: "The assistant has reached a temporary usage limit. Wait a little, then try again." }, { status: 429 });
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
