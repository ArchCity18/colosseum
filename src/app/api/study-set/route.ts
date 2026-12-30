import { GoogleGenAI } from "@google/genai";
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { z } from "zod";
import { consumeAiRequest } from "@/lib/ai-rate-limit";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { logServerEvent, reportServerError } from "@/lib/observability";
import { withModelFallback } from "@/lib/gemini";
import { buildStudySetPrompt, outputTokenBudget, resolveStudySetSize, studySetSizeForPages, type StudySetSize } from "@/lib/study-set-size";
import { documentSizeError, generationSource, parseStoredDocumentPath } from "@/lib/document-generation-server";
import { isProgrammeId, type ProgrammeSelection } from "@/lib/programme";
import { MAX_DOCUMENT_MARKDOWN_CHARS } from "@/lib/document-markdown";
import { accountCreditLimitBody, providerRateLimitBody } from "@/lib/ai-credits";

export const runtime = "nodejs";
export const maxDuration = 120;

const bucket = "colosseum-textbooks";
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
    return NextResponse.json({ error: "The saved document couldn’t be found. Choose it again and retry." }, { status: 400 });
  }
  const parsedRequest = requestSchema.safeParse(body);
  if (!parsedRequest.success) return NextResponse.json({ error: "Choose a saved document (PDF, PPTX or XLSX) to continue." }, { status: 400 });

  const storagePath = parsedRequest.data.storagePath;
  const quizFormat = parsedRequest.data.quizFormat;
  const programme = parsedRequest.data.programme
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
    void reportServerError("study_set.download_failed", downloadError, { route: "/api/study-set" });
    return NextResponse.json({ error: "Couldn’t read that saved document. Check that it still exists, then try again." }, { status: 404 });
  }
  const sizeError = documentSizeError(file.size, stored.kind);
  if (sizeError) return NextResponse.json({ error: sizeError }, { status: 413 });

  const fileBuffer = await file.arrayBuffer();
  const fileBytes = new Uint8Array(fileBuffer);
  // Size the deck/paper to the document: PDF pages, or slides/sheets
  // (density-adjusted) for Office files — same tiers either way.
  const pdfSize = stored.kind === "pdf" ? resolveStudySetSize(fileBytes) : null;
  const source = generationSource({
    kind: stored.kind,
    bytes: fileBytes,
    clientMarkdown: parsedRequest.data.markdown,
    clientConfidence: parsedRequest.data.markdownConfidence,
    pdfUnits: pdfSize?.pages,
    pdfUnitsEstimated: pdfSize?.pagesEstimated,
  });
  if (!source.ok) return NextResponse.json({ error: source.error }, { status: source.status });
  const size = stored.kind === "pdf" && pdfSize ? pdfSize : studySetSizeForPages(source.units, source.unitsEstimated);
  const schemas = schemasFor(size);

  // Consume quota only after the document is known to exist, be valid
  // and (for Office files) have generation-ready markdown, so a
  // missing/corrupt/weak file never burns the hourly allowance.
  const limit = await consumeAiRequest(supabase, "textbook_pdf");
  if (limit === "unavailable") return NextResponse.json({ error: "Document study tools are temporarily unavailable. Please try again shortly." }, { status: 503 });
  if (limit === "limited") return NextResponse.json(accountCreditLimitBody("document credits"), { status: 429 });

  const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: timeoutMs } });
  let remoteFileName: string | undefined;
  const markdownInput = source.markdown ?? "";
  const useMarkdown = Boolean(source.markdown);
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
          { type: "text", text: `Create the study set from this canonical markdown of the student's saved document. Use a clear title based on the document and do not assume a school or grading scheme.\n\n${markdownInput}` },
        ],
      }, { timeout: timeoutMs, maxRetries: 0 }));
      let output: unknown;
      try { output = JSON.parse(interaction.output_text || ""); } catch {
        return NextResponse.json({ error: "The study set couldn’t be formatted this time. Try the document again." }, { status: 502 });
      }
      const generatedSet = (quizFormat === "essay" ? schemas.essay : schemas.mcq).safeParse(output);
      if (!generatedSet.success) return NextResponse.json({ error: "The generated questions need another try. Retry with a different document or chapter." }, { status: 502 });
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
          documentKind: stored.kind,
          unitKind: source.unitKind,
          warnings: source.warnings,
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
      return NextResponse.json({ error: "Gemini couldn’t prepare that PDF. Try again or choose a shorter chapter." }, { status: 422 });
    }

    const interaction = await withModelFallback((model) => ai.interactions.create({
      model,
      store: false,
      system_instruction: buildStudySetPrompt(size, quizFormat, programme),
      generation_config: { max_output_tokens: outputTokenBudget(size, quizFormat) },
      response_format: { type: "text", mime_type: "application/json", schema: outputSchemaFor(quizFormat) },
      input: [
        { type: "text", text: "Create the study set from this saved document. Use a clear title based on the document and do not assume a school or grading scheme." },
        { type: "document", uri: remoteFile.uri, mime_type: "application/pdf" },
      ],
    }, { timeout: timeoutMs, maxRetries: 0 }));

    let output: unknown;
    try {
      output = JSON.parse(interaction.output_text || "");
    } catch {
      return NextResponse.json({ error: "The study set couldn’t be formatted this time. Try the document again." }, { status: 502 });
    }
    const generatedSet = (quizFormat === "essay" ? schemas.essay : schemas.mcq).safeParse(output);
    if (!generatedSet.success) return NextResponse.json({ error: "The generated questions need another try. Retry with a different document or chapter." }, { status: 502 });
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
        documentKind: stored.kind,
        unitKind: source.unitKind,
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
    if (status === 429) {
      // Study sets consume 1 document credit up front with no refund path.
      return NextResponse.json(
        providerRateLimitBody("The 1 document credit for this attempt was used."),
        { status: 429 });
    }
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
