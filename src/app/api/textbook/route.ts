import { GoogleGenAI } from "@google/genai";
import { AGENT_DISABLED_BODY, EDDY_APPROVAL_HEADER, eddyApprovalRevoked } from "@/lib/agent-ops";
import { spendApprovalCheck } from "@/lib/agent-approval-server";
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { z } from "zod";
import { consumeAiRequestUnits, peekAiCredits, refundAiRequestUnits } from "@/lib/ai-rate-limit";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { logServerEvent, reportServerError } from "@/lib/observability";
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
export const maxDuration = 180;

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
 * generation instead of getting a chapter at half price. The charge
 * is atomic or the request is refused (no staged fallback).
 */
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
  if (authError || !authData.user) return NextResponse.json({ error: "Please sign in again to create a textbook chapter." }, { status: 401 });

  if (requestBearerNeedsMfa(request, authData.user)) {
    return NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 });
  }
  // Stage E: an Eddy approval header must be server-issued
  // (HMAC), unexpired, and for this route/owner -- before any
  // claim or charge. No header = direct use, unaffected.
  const approvalCheck = spendApprovalCheck(
    request.headers.get(EDDY_APPROVAL_HEADER), "generate-textbook", authData.user.id);
  if (!approvalCheck.ok) {
    return NextResponse.json(
      { error: approvalCheck.message, code: "approval_unverified" }, { status: 403 });
  }

  const read = await readJsonBody(request, API_BODY_CAPS.textbook, deadline.signal);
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
  const programme: ProgrammeSelection | null = parsedRequest.data.programme
    ? { id: parsedRequest.data.programme.id as ProgrammeSelection["id"], customLabel: parsedRequest.data.programme.customLabel }
    : null;
  const stored = parseStoredDocumentPath(storagePath, authData.user.id);
  if (!stored) {
    return NextResponse.json({ error: "That document isn’t in your private library." }, { status: 403 });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return NextResponse.json({ error: "The study assistant is not configured yet." }, { status: 503 });

  // Stage A: claim + credit peek BEFORE download/extraction, so
  // duplicates and exhausted accounts burn no document work.
  const claim = await claimDurableIdempotency(
    supabase, "textbook", request.headers.get("idempotency-key"),
    hashIdempotencyPayload("textbook", {
      storagePath,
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
  if (peek && peek.remaining < TEXTBOOK_CREDIT_COST) {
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
  let pdfPlan: ReturnType<typeof resolveTextbookPlan> | null;
  try {
  const { data: file, error: downloadError } = await supabase.storage.from(bucket).download(storagePath);
  if (downloadError || !file) {
    void reportServerError("textbook.download_failed", downloadError, { route: "/api/textbook" });
    await settleClaim("released", undefined, "pre_charge_failure", 0); return NextResponse.json({ error: "Couldn’t read that saved document. Check that it still exists, then try again." }, { status: 404 });
  }
  const sizeError = documentSizeError(file.size, stored.kind);
  if (sizeError) { await settleClaim("released", undefined, "pre_charge_failure", 0); return NextResponse.json({ error: sizeError }, { status: 413 }); }
  fileBuffer = await file.arrayBuffer();
  const fileBytes = new Uint8Array(fileBuffer);
  pdfPlan = stored.kind === "pdf" ? resolveTextbookPlan(fileBytes) : null;
  source = await generationSource({
    kind: stored.kind,
    bytes: fileBytes,
    clientMarkdown: parsedRequest.data.markdown,
    clientConfidence: parsedRequest.data.markdownConfidence,
    pdfUnits: pdfPlan?.pages,
    pdfUnitsEstimated: pdfPlan?.pagesEstimated,
    signal: deadline.signal,
  });
  if (!source.ok) { await settleClaim("released", undefined, "pre_charge_failure", 0); return NextResponse.json({ error: source.error }, { status: source.status }); }
  } finally {
    releaseGate();
  }
  if (source.markdown) fileBuffer = new ArrayBuffer(0);
  const plan = stored.kind === "pdf" && pdfPlan ? pdfPlan : textbookPlanForPages(source.units, source.unitsEstimated);

  // Atomic charge, only after the document is known valid and (for
  // Office files) its markdown passed the quality gate.
  if (deadline.signal.aborted) {
    await settleClaim("released", undefined, "pre_charge_failure", 0);
    const failure = deadlineFailureBody(deadline, "Nothing was charged.");
    return NextResponse.json(failure.body, { status: failure.status });
  }
  const charge = await consumeAiRequestUnits(supabase, "textbook_pdf", TEXTBOOK_CREDIT_COST);
  if (claim.state === "claimed") claim.bindReservation(charge.reservationId);
  if (charge.result === "unavailable") { await settleClaim("released", undefined, "pre_charge_failure", 0); return NextResponse.json({ error: "Document study tools are temporarily unavailable. Please try again shortly." }, { status: 503 }); }
  if (charge.result === "limited") { await settleClaim("released", undefined, "pre_charge_failure", 0); return NextResponse.json(accountCreditLimitBody("document credits"), { status: 429 }); }
  let creditsCharged = charge.charged;
  // Every failure path below refunds down to the 1-credit gate price
  // and reports only what actually landed.
  const refundDownTo = async (net: number) => {
    if (creditsCharged > net) {
      creditsCharged -= await refundAiRequestUnits(
        supabase, "textbook_pdf", creditsCharged - net, charge.reservationId
      );
    }
  };
  const refundDownToGate = () => refundDownTo(1);

  const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: deadline.attemptTimeoutMs(timeoutMs) } });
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
      }, { timeout: deadline.attemptTimeoutMs(timeoutMs), maxRetries: 0, signal: deadline.signal }), deadline.signal);
      let output: unknown;
      try { output = JSON.parse(interaction.output_text || ""); } catch {
        await refundDownToGate();
        await settleClaim("failed_charge_stands", 502, "generation_failed", creditsCharged);
        return NextResponse.json({ error: "The chapter couldn’t be formatted this time. Try the PDF again." }, { status: 502 });
      }
      const parsedChapter = textbookSchemaFor(plan).safeParse(output);
      if (!parsedChapter.success) {
        await refundDownToGate();
        await settleClaim("failed_charge_stands", 502, "generation_failed", creditsCharged);
        return NextResponse.json({ error: "The chapter came back incomplete. Retry with a different PDF or a shorter chapter." }, { status: 502 });
      }
      const chapter = parsedChapter.data;
      if (!fitsTextbookStorage(chapter)) {
        await refundDownToGate();
        await settleClaim("failed_charge_stands", 502, "generation_failed", creditsCharged);
        return NextResponse.json({ error: "That chapter came back too large to save in this browser. Try a shorter PDF." }, { status: 502 });
      }
      await settleClaim("delivered", 200, "ok", creditsCharged);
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
      await refundDownToGate();
      await settleClaim("failed_charge_stands", 422, "generation_failed", creditsCharged);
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
    }, { timeout: deadline.attemptTimeoutMs(timeoutMs), maxRetries: 0, signal: deadline.signal }), deadline.signal);

    let output: unknown;
    try {
      output = JSON.parse(interaction.output_text || "");
    } catch {
      await refundDownToGate();
      await settleClaim("failed_charge_stands", 502, "generation_failed", creditsCharged);
      return NextResponse.json({ error: "The chapter couldn’t be formatted this time. Try the PDF again." }, { status: 502 });
    }
    const parsedChapter = textbookSchemaFor(plan).safeParse(output);
    if (!parsedChapter.success) {
      await refundDownToGate();
      await settleClaim("failed_charge_stands", 502, "generation_failed", creditsCharged);
      return NextResponse.json({ error: "The chapter came back incomplete. Retry with a different PDF or a shorter chapter." }, { status: 502 });
    }
    const chapter = parsedChapter.data;
    if (!fitsTextbookStorage(chapter)) {
      await refundDownToGate();
      await settleClaim("failed_charge_stands", 502, "generation_failed", creditsCharged);
      return NextResponse.json({ error: "That chapter came back too large to save in this browser. Try a shorter PDF." }, { status: 502 });
    }

    // Atomic charge already paid in full.
    await settleClaim("delivered", 200, "ok", creditsCharged);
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
    const status = statusOf(error);
    if (deadline.signal.aborted) {
      await refundDownTo(0);
      await settleClaim(
        creditsCharged === 0 ? "released" : "failed_charge_stands",
        undefined, "aborted", creditsCharged);
      void reportServerError("textbook.failed", error, { route: "/api/textbook", status });
      const failure = deadlineFailureBody(
        deadline,
        creditsCharged === 0
          ? "Your document credits were refunded."
          : `${creditsCharged} document credit${creditsCharged === 1 ? "" : "s"} could not be refunded.`,
      );
      return NextResponse.json({ ...failure.body, creditsCharged }, { status: failure.status });
    }
    await refundDownToGate();
    await settleClaim("failed_charge_stands", status ?? 502, "provider_error", creditsCharged);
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

export async function POST(request: NextRequest) {
  const deadline = createRouteDeadline(request.signal, API_ROUTE_BUDGETS_MS.textbook);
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
