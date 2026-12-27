import { GoogleGenAI } from "@google/genai";
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { z } from "zod";
import { consumeAiRequest } from "@/lib/ai-rate-limit";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { logServerEvent, reportServerError } from "@/lib/observability";
import { withModelFallback } from "@/lib/gemini";
import { buildStudySetPrompt, outputTokenBudget, resolveStudySetSize, type StudySetSize } from "@/lib/study-set-size";
import { isProgrammeId, type ProgrammeSelection } from "@/lib/programme";
import { markdownQuality, MAX_DOCUMENT_MARKDOWN_CHARS } from "@/lib/document-markdown";

export const runtime = "nodejs";
export const maxDuration = 120;

const bucket = "colosseum-textbooks";
const maxPdfBytes = 50 * 1024 * 1024;
const timeoutMs = 120_000;
const programmeSchema = z.object({
  id: z.string().refine(isProgrammeId),
  customLabel: z.string().trim().max(120).optional(),
}).optional();

const requestSchema = z.object({
  storagePath: z.string().min(3).max(512),
  quizFormat: z.enum(["multiple-choice", "essay"]).default("multiple-choice"),
  programme: programmeSchema,
  /**
   * Canonical markdown for this document (document-to-markdown
   * pipeline). When it passes the quality gate, generation reads the
   * markdown text instead of re-uploading the PDF to Gemini; credits
   * are unchanged. Weak markdown falls back to the PDF route.
   */
  markdown: z.string().max(MAX_DOCUMENT_MARKDOWN_CHARS).optional(),
  markdownConfidence: z.number().min(0).max(1).optional(),
});

/**
 * Validation schemas are built per sizing tier: a 3-page handout earns
 * 8 cards / 10 MCQ, a 90-page chapter earns 30 cards / 40 MCQ. Prompt
 * limits leave room for a 2-4 sentence case-study scenario plus the ask.
 */
function schemasFor(size: StudySetSize) {
  const flashcards = z.array(z.object({
    front: z.string().trim().min(1).max(800),
    back: z.string().trim().min(1).max(2000),
  })).length(size.flashcards);
  const kind = z.enum(["case-study", "direct"]).default("direct");
  return {
    mcq: z.object({
      title: z.string().trim().min(2).max(100),
      flashcards,
      quiz: z.object({
        title: z.string().trim().min(2).max(100),
        questions: z.array(z.object({
          kind,
          prompt: z.string().trim().min(1).max(2000),
          options: z.array(z.string().trim().min(1).max(600)).length(4),
          answer: z.number().int().min(0).max(3),
          marks: z.number().int().min(1).max(2).default(1),
        })).length(size.mcq.total).refine((qs) => qs.filter((q) => q.kind === "case-study").length === size.mcq.caseStudies, "case-study count must match tier"),
      }),
    }),
    essay: z.object({
      title: z.string().trim().min(2).max(100),
      flashcards,
      quiz: z.object({
        title: z.string().trim().min(2).max(100),
        questions: z.array(z.object({
          kind,
          prompt: z.string().trim().min(10).max(2400),
          modelAnswer: z.string().trim().min(50).max(5000),
          marks: z.number().int().min(5).max(25),
        })).length(size.essay.total).refine((qs) => qs.filter((q) => q.kind === "case-study").length === size.essay.caseStudies, "case-study count must match tier"),
      }),
    }),
  };
}

const flashcardsOutput = { type: "array", items: { type: "object", properties: { front: { type: "string" }, back: { type: "string" } }, required: ["front", "back"], additionalProperties: false } };

function outputSchemaFor(format: "multiple-choice" | "essay") {
  const kind = { type: "string", enum: ["case-study", "direct"] };
  const question = format === "essay"
    ? { type: "object", properties: { kind, prompt: { type: "string" }, modelAnswer: { type: "string" }, marks: { type: "integer" } }, required: ["kind", "prompt", "modelAnswer", "marks"], additionalProperties: false }
    : { type: "object", properties: { kind, prompt: { type: "string" }, options: { type: "array", items: { type: "string" } }, answer: { type: "integer" }, marks: { type: "integer" } }, required: ["kind", "prompt", "options", "answer", "marks"], additionalProperties: false };
  return {
    type: "object",
    properties: {
      title: { type: "string" },
      flashcards: flashcardsOutput,
      quiz: { type: "object", properties: { title: { type: "string" }, questions: { type: "array", items: question } }, required: ["title", "questions"], additionalProperties: false },
    },
    required: ["title", "flashcards", "quiz"],
    additionalProperties: false,
  };
}

function statusOf(error: unknown) {
  return error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : null;
}

export async function POST(request: NextRequest) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request couldn’t be verified. Refresh and try again." }, { status: 403 });
  }

  const supabase = await createClient(request);
  if (!supabase) return NextResponse.json({ error: "Sign-in service is not configured." }, { status: 503 });
  const { data: authData, error: authError } = await supabase.auth.getUser();
  if (authError || !authData.user) return NextResponse.json({ error: "Please sign in again to create a study set." }, { status: 401 });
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
  const quizFormat = parsedRequest.data.quizFormat;
  const programme = parsedRequest.data.programme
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
    void reportServerError("study_set.download_failed", downloadError, { route: "/api/study-set" });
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

  // Size the deck/paper to the PDF: page count from the bytes when readable,
  // byte-size estimate otherwise (see src/lib/study-set-size.ts).
  const size = resolveStudySetSize(pdfBytes);
  const schemas = schemasFor(size);

  // Consume quota only after the PDF is known to exist and be valid, so a
  // missing or corrupt file does not burn the student's hourly allowance.
  const limit = await consumeAiRequest(supabase, "textbook_pdf");
  if (limit === "unavailable") return NextResponse.json({ error: "PDF study tools are temporarily unavailable. Please try again shortly." }, { status: 503 });
  if (limit === "limited") return NextResponse.json({ error: "You’ve reached the PDF study tool’s hourly limit. Please try again later." }, { status: 429 });

  const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: timeoutMs } });
  let remoteFileName: string | undefined;
  const markdownInput = parsedRequest.data.markdown?.trim() ?? "";
  const markdownQualityResult = markdownInput
    ? markdownQuality(markdownInput, parsedRequest.data.markdownConfidence ?? 0)
    : null;
  const useMarkdown = Boolean(markdownQualityResult?.ok);
  try {
    if (useMarkdown) {
      logServerEvent("info", "study_set.from_markdown", { route: "/api/study-set", chars: markdownInput.length });
      const interaction = await withModelFallback((model) => ai.interactions.create({
        model,
        store: false,
        system_instruction: buildStudySetPrompt(size, quizFormat, programme),
        generation_config: { max_output_tokens: outputTokenBudget(size, quizFormat) },
        response_format: { type: "text", mime_type: "application/json", schema: outputSchemaFor(quizFormat) },
        input: [
          { type: "text", text: `Create the study set from this canonical markdown of the student's saved textbook PDF. Use a clear title based on the document and do not assume a school or grading scheme.\n\n${markdownInput}` },
        ],
      }, { timeout: timeoutMs, maxRetries: 0 }));
      let output: unknown;
      try { output = JSON.parse(interaction.output_text || ""); } catch {
        return NextResponse.json({ error: "The study set couldn’t be formatted this time. Try the PDF again." }, { status: 502 });
      }
      const generatedSet = (quizFormat === "essay" ? schemas.essay : schemas.mcq).safeParse(output);
      if (!generatedSet.success) return NextResponse.json({ error: "The generated questions need another try. Retry with a different PDF or chapter." }, { status: 502 });
      const data = generatedSet.data;
      const questions = data.quiz.questions.map((question) =>
        "modelAnswer" in question
          ? { kind: question.kind, prompt: question.prompt, options: [] as string[], answer: 0, modelAnswer: question.modelAnswer, marks: question.marks }
          : question
      );
      return NextResponse.json(
        {
          title: data.title,
          flashcards: data.flashcards,
          quiz: { title: data.quiz.title, format: quizFormat, questions },
          generatedFrom: "markdown",
          sizing: {
            pages: size.pages,
            pagesEstimated: size.pagesEstimated,
            flashcards: size.flashcards,
            questions: quizFormat === "essay" ? size.essay.total : size.mcq.total,
            caseStudies: questions.filter((question) => question.kind === "case-study").length,
          },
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
      return NextResponse.json({ error: "Gemini couldn’t prepare that PDF. Try again or choose a shorter chapter." }, { status: 422 });
    }

    const interaction = await withModelFallback((model) => ai.interactions.create({
      model,
      store: false,
      system_instruction: buildStudySetPrompt(size, quizFormat, programme),
      generation_config: { max_output_tokens: outputTokenBudget(size, quizFormat) },
      response_format: { type: "text", mime_type: "application/json", schema: outputSchemaFor(quizFormat) },
      input: [
        { type: "text", text: "Create the study set from this saved textbook PDF. Use a clear title based on the document and do not assume a school or grading scheme." },
        { type: "document", uri: remoteFile.uri, mime_type: "application/pdf" },
      ],
    }, { timeout: timeoutMs, maxRetries: 0 }));

    let output: unknown;
    try {
      output = JSON.parse(interaction.output_text || "");
    } catch {
      return NextResponse.json({ error: "The study set couldn’t be formatted this time. Try the PDF again." }, { status: 502 });
    }
    const generatedSet = (quizFormat === "essay" ? schemas.essay : schemas.mcq).safeParse(output);
    if (!generatedSet.success) return NextResponse.json({ error: "The generated questions need another try. Retry with a different PDF or chapter." }, { status: 502 });
    const data = generatedSet.data;
    const questions = data.quiz.questions.map((question) =>
      "modelAnswer" in question
        ? { kind: question.kind, prompt: question.prompt, options: [] as string[], answer: 0, modelAnswer: question.modelAnswer, marks: question.marks }
        : question
    );
    return NextResponse.json(
      {
        title: data.title,
        flashcards: data.flashcards,
        quiz: { title: data.quiz.title, format: quizFormat, questions },
        generatedFrom: "pdf",
        sizing: {
          pages: size.pages,
          pagesEstimated: size.pagesEstimated,
          flashcards: size.flashcards,
          questions: quizFormat === "essay" ? size.essay.total : size.mcq.total,
          caseStudies: questions.filter((question) => question.kind === "case-study").length,
        },
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error) {
    const status = statusOf(error);
    void reportServerError("study_set.failed", error, { route: "/api/study-set", status });
    if (status === 429) return NextResponse.json({ error: "The assistant has reached a temporary usage limit. Wait a little, then try again." }, { status: 429 });
    if (status === 503) return NextResponse.json({ error: "Gemini is busy right now. Please try again in a minute." }, { status: 503 });
    if (status === 504 || error instanceof Error && error.name === "TimeoutError") return NextResponse.json({ error: "This PDF took longer than expected. Try a shorter chapter or retry in a moment." }, { status: 504 });
    return NextResponse.json({ error: "The PDF couldn’t be turned into a study set right now. Please try again." }, { status: 502 });
  } finally {
    if (remoteFileName) {
      try {
        await ai.files.delete({ name: remoteFileName });
      } catch (error) {
        logServerEvent("warn", "study_set.cleanup_failed", { route: "/api/study-set", status: statusOf(error) }, error);
      }
    }
  }
}
