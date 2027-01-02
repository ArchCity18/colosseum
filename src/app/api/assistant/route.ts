import { NextResponse, type NextRequest } from "next/server";
import { AGENT_DISABLED_BODY, EDDY_APPROVAL_HEADER, eddyApprovalRevoked } from "@/lib/agent-ops";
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
  claimDurableIdempotency, idempotencyRefusal,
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
    supabase, "assistant", data.user.id, request.headers.get("idempotency-key"));
  const idempotencyBlock = idempotencyRefusal(claim);
  if (idempotencyBlock) {
    return NextResponse.json(idempotencyBlock.body, { status: idempotencyBlock.status });
  }
  const settleClaim = async (
    delivered: boolean, status?: number, code?: string,
  ) => {
    if (claim.state === "claimed" || claim.state === "no_key") {
      await claim.settle(delivered, { status, code });
    }
  };
  if (deadline.signal.aborted) {
    await settleClaim(false);
    const failure = deadlineFailureBody(deadline, "Nothing was charged.");
    return NextResponse.json(failure.body, { status: failure.status });
  }

  if (parsed.data.council) {
    // Council needs both providers; refuse clearly rather than silently
    // downgrading to a single model the student did not ask for.
    if (!apiKey || !groqApiKey) {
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
    if (outcome.kind === "aborted") {
      await settleClaim(false);
      const failure = deadlineFailureBody(
        deadline,
        outcome.creditsCharged === 0
          ? "Your credits were refunded."
          : `${outcome.creditsCharged} assistant credit${outcome.creditsCharged === 1 ? "" : "s"} could not be refunded.`,
      );
      return NextResponse.json(failure.body, { status: failure.status });
    }
    if (outcome.kind === "limited") {
      await settleClaim(false);
      return NextResponse.json(accountCreditLimitBody("study-assistant credits"), { status: 429 });
    }
    if (outcome.kind === "unavailable") {
      await settleClaim(false);
      return NextResponse.json({ error: "The assistant is temporarily unavailable. Please try again shortly." }, { status: 503 });
    }
    if (outcome.kind === "all-members-failed") {
      await settleClaim(false);
      void reportServerError("assistant.council_failed", null, { route: "/api/assistant", errors: outcome.errors.length });
      if (outcome.providerRateLimited) {
        // Council refunds down to the 1-credit gate when every member fails.
        return NextResponse.json(
          providerRateLimitBody("The council was refunded down to the 1-credit gate, so 1 assistant credit stands for this attempt."),
          { status: 429 });
      }
      return NextResponse.json({ error: "The AI Council couldn’t reply right now. Please try again in a moment, or turn AI Council off." }, { status: 502 });
    }
    await settleClaim(true);
    return NextResponse.json(outcome.result, { headers: { "Cache-Control": "private, no-store" } });
  }

  // Charge as a 1-credit reservation so an abort/timeout before an
  // answer is delivered can be refunded; provider failures keep the
  // existing pricing (the credit stands, disclosed below).
  const charge = await consumeAiRequestUnits(supabase, "assistant", 1);
  if (claim.state === "claimed") claim.bindReservation(charge.reservationId);
  if (charge.result === "unavailable") { await settleClaim(false); return NextResponse.json({ error: "The assistant is temporarily unavailable. Please try again shortly." }, { status: 503 }); }
  if (charge.result === "limited") { await settleClaim(false); return NextResponse.json(accountCreditLimitBody("study-assistant credits"), { status: 429 }); }

  try {
    if (!apiKey) throw Object.assign(new Error("Gemini is not configured"), { status: 503 });
    const answer = await askGeminiText(
      apiKey, messages, systemInstruction, deadline.signal,
      deadline.attemptTimeoutMs(25_000));
    await settleClaim(true);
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
        await settleClaim(true);
        return NextResponse.json({ answer }, { headers: { "Cache-Control": "private, no-store" } });
      } catch (groqError) {
        void reportServerError("assistant.groq_fallback_failed", groqError, { route: "/api/assistant" });
      }
    }
    await settleClaim(false);
    const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : null;
    void reportServerError("assistant.failed", error, { route: "/api/assistant", status });
    if (deadline.signal.aborted) {
      const refunded = await refundAiRequestUnits(supabase, "assistant", 1, charge.reservationId);
      const failure = deadlineFailureBody(
        deadline,
        refunded > 0 ? "Your credit was refunded." : "The 1 assistant credit for this attempt was used.",
      );
      return NextResponse.json(failure.body, { status: failure.status });
    }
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
