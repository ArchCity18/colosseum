import { NextResponse, type NextRequest } from "next/server";
import { AGENT_DISABLED_BODY, EDDY_APPROVAL_HEADER, eddyApprovalRevoked } from "@/lib/agent-ops";
import { spendApprovalCheck } from "@/lib/agent-approval-server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { consumeAiRequestUnits, refundAiRequestUnits } from "@/lib/ai-rate-limit";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { reportServerError } from "@/lib/observability";
import { isModelFallbackError } from "@/lib/gemini";
import { askGroq } from "@/lib/groq";
import { assistantCodeInstruction, isProgrammeId, type ProgrammeSelection } from "@/lib/programme";
import { askGeminiText, runAssistantCouncil } from "@/lib/assistant-server";
import { accountCreditLimitBody, providerRateLimitBody } from "@/lib/ai-credits";
import { assistantModeInstruction, parseAssistantStudyMode, type AssistantStudyMode } from "@/lib/learning";
import {
  API_BODY_CAPS, API_ROUTE_BUDGETS_MS, bodyTooLargeBody, createRouteDeadline,
  deadlineFailureBody,
  readJsonBody, providerGate, ExtractionBusyError, extractionBusyBody, type RouteDeadline,
} from "@/lib/api-reliability";
import {
  claimDurableIdempotency, hashIdempotencyPayload, idempotencyKeyRefusal,
  idempotencyRefusal, type IdempotencyOutcome,
} from "@/lib/durable-idempotency";

export const runtime = "nodejs";
const SYSTEM_INSTRUCTION = "You are Colosseum’s study tutor. Help the student understand and practice academic ideas with clear, age-appropriate explanations. Break difficult topics into steps, ask guiding questions when useful, and encourage the student to do their own work. Be supportive and respectful. Do not claim to have seen course files, grades, or school records unless they are included in the current conversation. If unsure, say so.";

const messageSchema = z.object({
  role: z.enum(["user", "model"]),
  content: z.string().trim().min(1).max(30000),
}).superRefine((m, ctx) => {
  if (m.role === "user" && m.content.length > 3000) ctx.addIssue({ code: "custom", message: "Question is too long." });
}).transform((m) => m.role === "model" && m.content.length > 3000
  ? { ...m, content: `${m.content.slice(0, 3000)}… [earlier answer truncated]` }
  : m);

const requestSchema = z.object({
  messages: z.array(messageSchema).min(1).max(12),
  programme: z.object({
    id: z.string().refine(isProgrammeId),
    customLabel: z.string().trim().max(120).optional(),
  }).optional(),
  council: z.boolean().optional().default(false),
  studyMode: z.enum(["normal", "try-first", "explain-back"]).optional().default("normal"),
});

function systemInstructionFor(programme: ProgrammeSelection | null, studyMode: AssistantStudyMode = "normal"): string {
  const parts = [SYSTEM_INSTRUCTION, assistantCodeInstruction(programme), assistantModeInstruction(studyMode)].filter(Boolean);
  return parts.join(" ");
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

  const { data, error: authError } = await supabase.auth.getUser();
  if (authError || !data.user) {
    return NextResponse.json({ error: "Please sign in again to use the study assistant." }, { status: 401 });
  }

  if (requestBearerNeedsMfa(request, data.user)) {
    return NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 });
  }
  // Stage E: an Eddy approval header must be server-issued
  // (HMAC), unexpired, and for this route/owner -- before any
  // claim or charge. No header = direct use, unaffected.
  const approvalCheck = spendApprovalCheck(
    request.headers.get(EDDY_APPROVAL_HEADER), "council-explain", data.user.id);
  if (!approvalCheck.ok) {
    return NextResponse.json(
      { error: approvalCheck.message, code: "approval_unverified" }, { status: 403 });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  const groqApiKey = process.env.GROQ_API_KEY;
  if (!apiKey && !groqApiKey) return NextResponse.json({ error: "The study assistant is not configured yet." }, { status: 503 });

  const read = await readJsonBody(request, API_BODY_CAPS.assistant, deadline.signal);
  if (!read.ok) {
    if (read.kind === "too_large") {
      return NextResponse.json(
        bodyTooLargeBody("That conversation is too large. Start a shorter chat.", read.maxBytes),
        { status: 413 });
    }
    return NextResponse.json({ error: "The message wasn’t readable. Please try again." }, { status: 400 });
  }
  const raw: unknown = read.value;

  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ error: "Send up to 12 short messages, each under 3,000 characters." }, { status: 400 });

  const messages = parsed.data.messages;
  const programme: ProgrammeSelection | null = parsed.data.programme
    ? { id: parsed.data.programme.id as ProgrammeSelection["id"], customLabel: parsed.data.programme.customLabel }
    : null;
  const systemInstruction = systemInstructionFor(programme, parseAssistantStudyMode(parsed.data.studyMode));
  if (messages.at(-1)?.role !== "user" || messages.filter((item) => item.role === "user").length < messages.filter((item) => item.role === "model").length || messages.reduce((sum, item) => sum + item.content.length, 0) > 12000) {
    return NextResponse.json({ error: "Please send a new question with a shorter conversation." }, { status: 400 });
  }

  const claim = await claimDurableIdempotency(
    supabase, "assistant", request.headers.get("idempotency-key"),
    hashIdempotencyPayload("assistant", {
      messages,
      programme: parsed.data.programme ?? null,
      council: parsed.data.council,
      studyMode: parsed.data.studyMode,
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
  if (deadline.signal.aborted) {
    await settleClaim("released", undefined, "aborted_before_charge", 0);
    const failure = deadlineFailureBody(deadline, "Nothing was charged.");
    return NextResponse.json(failure.body, { status: failure.status });
  }

  if (parsed.data.council) {
    // Council needs both providers; refuse clearly rather than silently
    // downgrading to a single model the student did not ask for.
    if (!apiKey || !groqApiKey) {
      await settleClaim("released", 503, "council_not_configured", 0);
      return NextResponse.json(
        { error: "AI Council isn't available right now because one of its models isn't configured. Turn AI Council off to ask with a single model." },
        { status: 503 }
      );
    }
    const outcome = await runAssistantCouncil({
      supabase,
      geminiApiKey: apiKey,
      groqApiKey,
      messages,
      systemInstruction,
      signal: deadline.signal,
    });
    if (claim.state === "claimed" && outcome.kind !== "limited" && outcome.kind !== "unavailable") {
      claim.bindReservation(outcome.reservationId);
    }
    if (outcome.kind === "aborted") {
      await settleClaim(
        outcome.creditsCharged > 0 ? "failed_charge_stands" : "released",
        undefined, "aborted", outcome.creditsCharged);
      const failure = deadlineFailureBody(
        deadline,
        outcome.creditsCharged === 0
          ? "Your credits were refunded."
          : `${outcome.creditsCharged} assistant credit${outcome.creditsCharged === 1 ? "" : "s"} could not be refunded.`,
      );
      return NextResponse.json(failure.body, { status: failure.status });
    }
    if (outcome.kind === "limited") {
      await settleClaim("released", 429, "credit_limited", 0);
      return NextResponse.json(accountCreditLimitBody("study-assistant credits"), { status: 429 });
    }
    if (outcome.kind === "unavailable") {
      await settleClaim("released", 503, "charge_unavailable", 0);
      return NextResponse.json({ error: "The assistant is temporarily unavailable. Please try again shortly." }, { status: 503 });
    }
    if (outcome.kind === "all-members-failed") {
      // Council refunded down to the 1-credit gate: that gate stands,
      // so the key must stay terminal — releasing it would let a
      // retry charge the gate again for the same attempt.
      await settleClaim(
        outcome.creditsCharged > 0 ? "failed_charge_stands" : "released",
        outcome.providerRateLimited ? 429 : 502, "council_failed",
        outcome.creditsCharged);
      void reportServerError("assistant.council_failed", null, { route: "/api/assistant", errors: outcome.errors.length });
      if (outcome.providerRateLimited) {
        // Council refunds down to the 1-credit gate when every member fails.
        return NextResponse.json(
          providerRateLimitBody("The council was refunded down to the 1-credit gate, so 1 assistant credit stands for this attempt."),
          { status: 429 });
      }
      return NextResponse.json({ error: "The AI Council couldn’t reply right now. Please try again in a moment, or turn AI Council off." }, { status: 502 });
    }
    await settleClaim(
      outcome.result.council.creditsCharged < 3
        ? "partial_charge_stands" : "delivered",
      200, "ok", outcome.result.council.creditsCharged);
    return NextResponse.json(outcome.result, { headers: { "Cache-Control": "private, no-store" } });
  }

  // Charge as a 1-credit reservation so an abort/timeout before an
  // answer is delivered can be refunded; provider failures keep the
  // existing pricing (the credit stands, disclosed below).
  const charge = await consumeAiRequestUnits(supabase, "assistant", 1);
  if (claim.state === "claimed") claim.bindReservation(charge.reservationId);
  if (charge.result === "unavailable") { await settleClaim("released", 503, "charge_unavailable", 0); return NextResponse.json({ error: "The assistant is temporarily unavailable. Please try again shortly." }, { status: 503 }); }
  if (charge.result === "limited") { await settleClaim("released", 429, "credit_limited", 0); return NextResponse.json(accountCreditLimitBody("study-assistant credits"), { status: 429 }); }

  try {
    if (!apiKey) throw Object.assign(new Error("Gemini is not configured"), { status: 503 });
    const answer = await askGeminiText(
      apiKey, messages, systemInstruction, deadline.signal,
      deadline.attemptTimeoutMs(25_000));
    await settleClaim("delivered", 200, "ok", 1);
    return NextResponse.json({ answer }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    // Invisible provider switch: Gemini quota/availability failures retry on
    // Groq's free tier when a key is configured. Students see one assistant.
    if (groqApiKey && !deadline.signal.aborted && isModelFallbackError(error)) {
      try {
        const answer = await askGroq({
          apiKey: groqApiKey, messages, systemInstruction,
          signal: deadline.signal, timeoutMs: deadline.attemptTimeoutMs(30_000),
        });
        await settleClaim("delivered", 200, "ok", 1);
        return NextResponse.json({ answer }, { headers: { "Cache-Control": "private, no-store" } });
      } catch (groqError) {
        void reportServerError("assistant.groq_fallback_failed", groqError, { route: "/api/assistant" });
      }
    }
    const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : null;
    void reportServerError("assistant.failed", error, { route: "/api/assistant", status });
    if (deadline.signal.aborted) {
      const refunded = await refundAiRequestUnits(supabase, "assistant", 1, charge.reservationId);
      await settleClaim(
        refunded > 0 ? "released" : "failed_charge_stands",
        undefined, "aborted", refunded > 0 ? 0 : 1);
      const failure = deadlineFailureBody(
        deadline,
        refunded > 0 ? "Your credit was refunded." : "The 1 assistant credit for this attempt was used.",
      );
      return NextResponse.json(failure.body, { status: failure.status });
    }
    // Provider failure: the 1 credit stands (disclosed below), so
    // the key stays terminal and a same-key retry cannot re-charge.
    await settleClaim("failed_charge_stands", status ?? 502, "provider_error", 1);
    if (status === 429) {
      // Single questions consume 1 credit up front with no refund path.
      return NextResponse.json(
        providerRateLimitBody("The 1 assistant credit for this attempt was used."),
        { status: 429 });
    }
    if (status === 503) {
      return NextResponse.json({ error: "Gemini is busy right now. Please try your question again in a minute." }, { status: 503 });
    }
    if (status === 401 || status === 403) {
      return NextResponse.json({ error: "The assistant’s Gemini key needs attention. Please contact the workspace owner." }, { status: 503 });
    }
    if (status === 404) {
      return NextResponse.json({ error: "The selected Gemini model is unavailable. Please contact the workspace owner." }, { status: 503 });
    }
    if (status === 504 || error instanceof Error && error.name === "TimeoutError") {
      return NextResponse.json({ error: "That took longer than expected. Please try again." }, { status: 504 });
    }
    return NextResponse.json({ error: "The study assistant couldn’t reply right now. Please try again in a moment." }, { status: 502 });
  }
}

export const maxDuration = 90;

export async function POST(request: NextRequest) {
  const deadline = createRouteDeadline(request.signal, API_ROUTE_BUDGETS_MS.assistant);
  let release: (() => void) | undefined;
  try {
    release = await providerGate().acquire("provider", deadline.signal);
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
