import { GoogleGenAI } from "@google/genai";
import { AGENT_DISABLED_BODY, EDDY_APPROVAL_HEADER, eddyApprovalRevoked } from "@/lib/agent-ops";
import { spendApprovalCheck } from "@/lib/agent-approval-server";
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { z } from "zod";
import { consumeAiRequestUnits, peekAiCredits, refundAiRequestUnits } from "@/lib/ai-rate-limit";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { logServerEvent, reportServerError } from "@/lib/observability";
import { withModelFallback } from "@/lib/gemini";
import { buildStudySetPrompt, outputTokenBudget, resolveStudySetSize, studySetSizeForPages, type StudySetSize } from "@/lib/study-set-size";
import { documentSizeError, generationSource, parseStoredDocumentPath } from "@/lib/document-generation-server";
import { isProgrammeId, type ProgrammeSelection } from "@/lib/programme";
import { MAX_DOCUMENT_MARKDOWN_CHARS } from "@/lib/document-markdown";
import { accountCreditLimitBody, providerRateLimitBody } from "@/lib/ai-credits";
import {
  API_BODY_CAPS, API_ROUTE_BUDGETS_MS, ExtractionBusyError, abortableSleep,
  bodyTooLargeBody, createRouteDeadline, deadlineFailureBody,
  documentExtractionGate, documentGenerationGate, extractionBusyBody,
  readJsonBody, type RouteDeadline,
} from "@/lib/api-reliability";
import {
  claimDurableIdempotency, hashIdempotencyContent, hashIdempotencyPayload,
  idempotencyKeyRefusal, idempotencyRefusal, type IdempotencyOutcome,
} from "@/lib/durable-idempotency";

export const runtime = "nodejs";
export const maxDuration = 180;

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
  const topic = z.string().trim().min(1).max(160).optional();
  const flashcards = z.array(z.object({
    front: z.string().trim().min(1).max(800),
    back: z.string().trim().min(1).max(2000),
    topic,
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
          topic,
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
          topic,
        })).length(size.essay.total).refine((qs) => qs.filter((q) => q.kind === "case-study").length === size.essay.caseStudies, "case-study count must match tier"),
      }),
    }),
  };
}

const flashcardsOutput = { type: "array", items: { type: "object", properties: { front: { type: "string" }, back: { type: "string" }, topic: { type: "string" } }, required: ["front", "back", "topic"], additionalProperties: false } };

function outputSchemaFor(format: "multiple-choice" | "essay") {
  const kind = { type: "string", enum: ["case-study", "direct"] };
  const question = format === "essay"
    ? { type: "object", properties: { kind, prompt: { type: "string" }, modelAnswer: { type: "string" }, marks: { type: "integer" }, topic: { type: "string" } }, required: ["kind", "prompt", "modelAnswer", "marks", "topic"], additionalProperties: false }
    : { type: "object", properties: { kind, prompt: { type: "string" }, options: { type: "array", items: { type: "string" } }, answer: { type: "integer" }, marks: { type: "integer" }, topic: { type: "string" } }, required: ["kind", "prompt", "options", "answer", "marks", "topic"], additionalProperties: false };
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

async function handlePost(request: NextRequest, deadline: RouteDeadline) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request couldn’t be verified. Refresh and try again." }, { status: 403 });
  }
  const keyRefusal = idempotencyKeyRefusal(request.headers.get("idempotency-key"));
  if (keyRefusal) return NextResponse.json(keyRefusal.body, { status: keyRefusal.status });
  // Eddy kill switch revokes issued spend proposals (Stage 5):
  // an approval-carrying request is refused before claim/charge
  // while Eddy is off. Direct (non-Eddy) use is unaffected.
  if (eddyApprovalRevoked(request.headers.get(EDDY_APPROVAL_HEADER))) {
    return NextResponse.json(AGENT_DISABLED_BODY, { status: 503 });
  }

  const supabase = await createClient(request);
  if (!supabase) return NextResponse.json({ error: "Sign-in service is not configured." }, { status: 503 });
  const { data: authData, error: authError } = await supabase.auth.getUser();
  if (authError || !authData.user) return NextResponse.json({ error: "Please sign in again to create a study set." }, { status: 401 });
  if (requestBearerNeedsMfa(request, authData.user)) {
    return NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 });
  }
  // Stage E: an Eddy approval header must be server-issued
  // (HMAC), unexpired, and for this route/owner -- before any
  // claim or charge. No header = direct use, unaffected.
  const approvalCheck = spendApprovalCheck(
    request.headers.get(EDDY_APPROVAL_HEADER), "generate-study-set", authData.user.id);
  if (!approvalCheck.ok) {
    return NextResponse.json(
      { error: approvalCheck.message, code: "approval_unverified" }, { status: 403 });
  }

  const read = await readJsonBody(request, API_BODY_CAPS.studySet, deadline.signal);
  if (!read.ok) {
    if (read.kind === "too_large") {
      return NextResponse.json(bodyTooLargeBody("That request is too large.", read.maxBytes), { status: 413 });
    }
    return NextResponse.json({ error: "The saved document couldn’t be found. Choose it again and retry." }, { status: 400 });
  }
  const body: unknown = read.value;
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

  // Extraction gate: bound concurrent 50 MiB downloads + Office/PDF
  // extraction on this instance (released before provider generation).
  // Stage A: claim + credit peek BEFORE download/extraction, so
  // duplicates and exhausted accounts burn no document work.
  const claim = await claimDurableIdempotency(
    supabase, "study-set", request.headers.get("idempotency-key"),
    hashIdempotencyPayload("study-set", {
      storagePath,
      quizFormat,
      programme: parsedRequest.data.programme ?? null,
      markdownHash: parsedRequest.data.markdown
        ? hashIdempotencyContent(parsedRequest.data.markdown) : null,
      markdownConfidence: parsedRequest.data.markdownConfidence ?? null,
      approval: request.headers.get(EDDY_APPROVAL_HEADER),
    }));
  const idempotencyBlock = idempotencyRefusal(claim);
  if (idempotencyBlock) {
    return NextResponse.json(idempotencyBlock.body, { status: idempotencyBlock.status });
  }
  const settleClaim = async (
    outcome: IdempotencyOutcome, status?: number, code?: string,
    netCreditsCharged?: number,
  ) => {
    if (claim.state === "claimed") {
      await claim.settle(outcome, { status, code, netCreditsCharged });
    }
  };
  const peek = await peekAiCredits(supabase, "textbook_pdf");
  if (peek && peek.remaining < 1) {
    await settleClaim("released", undefined, "pre_charge_failure", 0);
    return NextResponse.json(accountCreditLimitBody("document credits"), { status: 429 });
  }
  let releaseGate: () => void;
  try {
    releaseGate = await documentExtractionGate().acquire(authData.user.id, deadline.signal, { throttle: true });
  } catch (error) {
    await settleClaim("released", undefined, "pre_charge_failure", 0);
    if (error instanceof ExtractionBusyError) {
      return NextResponse.json(extractionBusyBody(error), {
        status: error.status,
        headers: { "Retry-After": String(error.retryAfterSeconds) },
      });
    }
    const failure = deadlineFailureBody(deadline, "Nothing was charged.");
    return NextResponse.json(failure.body, { status: failure.status });
  }
  let fileBuffer: ArrayBuffer;
  let source: Awaited<ReturnType<typeof generationSource>>;
  let pdfSize: ReturnType<typeof resolveStudySetSize> | null;
  try {
  const { data: file, error: downloadError } = await supabase.storage.from(bucket).download(storagePath);
  if (downloadError || !file) {
    void reportServerError("study_set.download_failed", downloadError, { route: "/api/study-set" });
    await settleClaim("released", undefined, "pre_charge_failure", 0); return NextResponse.json({ error: "Couldn’t read that saved document. Check that it still exists, then try again." }, { status: 404 });
  }
  const sizeError = documentSizeError(file.size, stored.kind);
  if (sizeError) { await settleClaim("released", undefined, "pre_charge_failure", 0); return NextResponse.json({ error: sizeError }, { status: 413 }); }

  fileBuffer = await file.arrayBuffer();
  const fileBytes = new Uint8Array(fileBuffer);
  // Size the deck/paper to the document: PDF pages, or slides/sheets
  // (density-adjusted) for Office files — same tiers either way.
  pdfSize = stored.kind === "pdf" ? resolveStudySetSize(fileBytes) : null;
  source = await generationSource({
    kind: stored.kind,
    bytes: fileBytes,
    clientMarkdown: parsedRequest.data.markdown,
    clientConfidence: parsedRequest.data.markdownConfidence,
    pdfUnits: pdfSize?.pages,
    pdfUnitsEstimated: pdfSize?.pagesEstimated,
    signal: deadline.signal,
  });
  if (!source.ok) { await settleClaim("released", undefined, "pre_charge_failure", 0); return NextResponse.json({ error: source.error }, { status: source.status }); }
  } finally {
    releaseGate();
  }
  if (source.markdown) fileBuffer = new ArrayBuffer(0);
  const size = stored.kind === "pdf" && pdfSize ? pdfSize : studySetSizeForPages(source.units, source.unitsEstimated);
  const schemas = schemasFor(size);

  // Consume quota only after the document is known to exist, be valid
  // and (for Office files) have generation-ready markdown, so a
  // missing/corrupt/weak file never burns the hourly allowance.
  if (deadline.signal.aborted) {
    await settleClaim("released", undefined, "pre_charge_failure", 0);
    const failure = deadlineFailureBody(deadline, "Nothing was charged.");
    return NextResponse.json(failure.body, { status: failure.status });
  }
  // 1-credit reservation so abort/timeout before delivery refunds.
  const charge = await consumeAiRequestUnits(supabase, "textbook_pdf", 1);
  if (claim.state === "claimed") claim.bindReservation(charge.reservationId);
  if (charge.result === "unavailable") { await settleClaim("released", undefined, "pre_charge_failure", 0); return NextResponse.json({ error: "Document study tools are temporarily unavailable. Please try again shortly." }, { status: 503 }); }
  if (charge.result === "limited") { await settleClaim("released", undefined, "pre_charge_failure", 0); return NextResponse.json(accountCreditLimitBody("document credits"), { status: 429 }); }

  const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: deadline.attemptTimeoutMs(timeoutMs) } });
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
      }, { timeout: deadline.attemptTimeoutMs(timeoutMs), maxRetries: 0, signal: deadline.signal }), deadline.signal);
      let output: unknown;
      try { output = JSON.parse(interaction.output_text || ""); } catch {
        await settleClaim("failed_charge_stands", 502, "generation_failed", 1);
        return NextResponse.json({ error: "The study set couldn’t be formatted this time. Try the document again." }, { status: 502 });
      }
      const generatedSet = (quizFormat === "essay" ? schemas.essay : schemas.mcq).safeParse(output);
      if (!generatedSet.success) { await settleClaim("failed_charge_stands", 502, "generation_failed", 1); return NextResponse.json({ error: "The generated questions need another try. Retry with a different document or chapter." }, { status: 502 }); }
      const data = generatedSet.data;
      const questions = data.quiz.questions.map((question) =>
        "modelAnswer" in question
          ? { kind: question.kind, prompt: question.prompt, options: [] as string[], answer: 0, modelAnswer: question.modelAnswer, marks: question.marks, topic: question.topic }
          : question
      );
      await settleClaim("delivered", 200, "ok", 1);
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
      config: {
        mimeType: "application/pdf",
        displayName: "Colosseum textbook PDF",
        abortSignal: deadline.signal,
      },
    });
    remoteFileName = remoteFile.name;
    if (!remoteFileName || !remoteFile.uri) throw new Error("Gemini file upload did not return a usable file.");

    const processingDeadline = Date.now() + Math.min(timeoutMs, deadline.remainingMs());
    while (remoteFile.state === "PROCESSING" && Date.now() < processingDeadline) {
      await abortableSleep(1500, deadline.signal);
      remoteFile = await ai.files.get({
        name: remoteFileName,
        config: { abortSignal: deadline.signal },
      });
    }
    if (remoteFile.state !== "ACTIVE") {
      await settleClaim("failed_charge_stands", 502, "generation_failed", 1);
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
    }, { timeout: deadline.attemptTimeoutMs(timeoutMs), maxRetries: 0, signal: deadline.signal }), deadline.signal);

    let output: unknown;
    try {
      output = JSON.parse(interaction.output_text || "");
    } catch {
      await settleClaim("failed_charge_stands", 502, "generation_failed", 1);
      return NextResponse.json({ error: "The study set couldn’t be formatted this time. Try the document again." }, { status: 502 });
    }
    const generatedSet = (quizFormat === "essay" ? schemas.essay : schemas.mcq).safeParse(output);
    if (!generatedSet.success) { await settleClaim("failed_charge_stands", 502, "generation_failed", 1); return NextResponse.json({ error: "The generated questions need another try. Retry with a different document or chapter." }, { status: 502 }); }
    const data = generatedSet.data;
    const questions = data.quiz.questions.map((question) =>
      "modelAnswer" in question
        ? { kind: question.kind, prompt: question.prompt, options: [] as string[], answer: 0, modelAnswer: question.modelAnswer, marks: question.marks, topic: question.topic }
        : question
    );
    await settleClaim("delivered", 200, "ok", 1);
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
    if (deadline.signal.aborted) {
      const refunded = await refundAiRequestUnits(supabase, "textbook_pdf", 1, charge.reservationId);
      await settleClaim(
        refunded > 0 ? "released" : "failed_charge_stands",
        undefined, "aborted", refunded > 0 ? 0 : 1);
      const failure = deadlineFailureBody(
        deadline,
        refunded > 0 ? "Your document credit was refunded." : "The 1 document credit for this attempt was used.",
      );
      return NextResponse.json(failure.body, { status: failure.status });
    }
    // Provider failure: the 1 credit stands, so the key stays terminal.
    await settleClaim("failed_charge_stands", status ?? 502, "provider_error", 1);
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

export async function POST(request: NextRequest) {
  const deadline = createRouteDeadline(request.signal, API_ROUTE_BUDGETS_MS.studySet);
  let release: (() => void) | undefined;
  try {
    const gateClient = await createClient(request);
    const gateUser = gateClient ? (await gateClient.auth.getUser()).data.user : null;
    if (gateUser) release = await documentGenerationGate().acquire(gateUser.id, deadline.signal, { throttle: true });
    return await handlePost(request, deadline);
  } catch (error) {
    if (error instanceof ExtractionBusyError) {
      return NextResponse.json(extractionBusyBody(error), { status: error.status, headers: { "Retry-After": String(error.retryAfterSeconds) } });
    }
    const failure = deadlineFailureBody(deadline, "Nothing was charged.");
    return NextResponse.json(failure.body, { status: failure.status });
  } finally {
    release?.();
    deadline.dispose();
  }
}
