import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { consumeAiRequestUnits, refundAiRequestUnits } from "@/lib/ai-rate-limit";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { reportServerError, logServerEvent } from "@/lib/observability";
import { AGENT_PRICING } from "@/lib/agent-knowledge";
import { agentChargeDecision, agentEnabled, parseAgentSnapshot, runAgentHarness } from "@/lib/agent";
import { parseAgentMemory } from "@/lib/agent-memory";
import { geminiAgentModel } from "@/lib/agent-server";
import { accountCreditLimitBody } from "@/lib/ai-credits";
import {
  API_BODY_CAPS, API_ROUTE_BUDGETS_MS, bodyTooLargeBody, createRouteDeadline,
  deadlineFailureBody,
  readJsonBody, type RouteDeadline,
} from "@/lib/api-reliability";
import {
  claimDurableIdempotency, idempotencyRefusal,
} from "@/lib/durable-idempotency";

export const runtime = "nodejs";

/**
 * Agent run endpoint. Gemini only (snapshot may carry document
 * markdown — never Groq/Qwen/DeepSeek). Base run charged atomically
 * (2 assistant credits, read tools included); refunded if the
 * harness/model fails before any tool success. Write/spend actions
 * are only proposed here; execution happens after the student's
 * approval card, through existing routes that re-check ownership
 * and charge their own credits. Kill switch: AGENT_ENABLED=false.
 */

const requestSchema = z.object({
  goal: z.string().trim().min(2).max(3_000),
  budgetAssistantCredits: z.number().int().min(0).max(40),
  snapshot: z.unknown(),
  memory: z.unknown().optional(),
});

async function handlePost(request: NextRequest, deadline: RouteDeadline) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request couldn’t be verified. Refresh and try again." }, { status: 403 });
  }
  if (!agentEnabled()) {
    return NextResponse.json(
      { error: "Eddy is turned off right now. The study assistant still works as normal.", agentDisabled: true },
      { status: 503 });
  }
  const supabase = await createClient(request);
  if (!supabase) return NextResponse.json({ error: "Sign-in service is not configured." }, { status: 503 });
  const { data, error: authError } = await supabase.auth.getUser();
  if (authError || !data.user) {
    return NextResponse.json({ error: "Please sign in again to ask Eddy." }, { status: 401 });
  }
  if (requestBearerNeedsMfa(request, data.user)) {
    return NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 });
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return NextResponse.json({ error: "Eddy is not configured yet." }, { status: 503 });

  const read = await readJsonBody(request, API_BODY_CAPS.agent);
  if (!read.ok) {
    if (read.kind === "too_large") {
      return NextResponse.json(
        bodyTooLargeBody("That workspace snapshot is too large for one agent run.", read.maxBytes),
        { status: 413 });
    }
    return NextResponse.json({ error: "The request wasn’t readable. Please try again." }, { status: 400 });
  }
  const raw: unknown = read.value;
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ error: "Send a goal, a credit budget, and your workspace snapshot." }, { status: 400 });

  const snapshot = parseAgentSnapshot(parsed.data.snapshot);
  if (!snapshot) return NextResponse.json({ error: "That workspace snapshot couldn’t be validated." }, { status: 400 });
  // Cross-account isolation: the snapshot must belong to the session user.
  if (snapshot.ownerId !== data.user.id) {
    return NextResponse.json({ error: "That snapshot doesn’t belong to your account. Refresh and try again." }, { status: 403 });
  }
  const memory = parsed.data.memory ? parseAgentMemory(parsed.data.memory) : undefined;
  // Consent off = no memory read: drop it server-side even if sent.
  const usableMemory = memory?.consent ? memory : undefined;

  if (parsed.data.budgetAssistantCredits < AGENT_PRICING.baseRunAssistantCredits) {
    return NextResponse.json({
      status: "refused-budget",
      answer: `An agent run costs ${AGENT_PRICING.baseRunAssistantCredits} assistant credits (read tools and plan included). Nothing ran and nothing was charged.`,
      proposals: [], audit: [], steps: 0,
      credits: { baseAssistant: 0, proposedAssistant: 0, proposedDocument: 0 },
      gapTopic: null, deepLinks: [], citations: [], confidence: "low", loop: [], escalation: null,
    }, { headers: { "Cache-Control": "private, no-store" } });
  }

  // Duplicate submission guard (in-memory, single instance): a
  // retry reusing the same Idempotency-Key never charges twice.
  const claim = await claimDurableIdempotency(
    supabase, "agent", data.user.id, request.headers.get("idempotency-key"));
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
  const charge = await consumeAiRequestUnits(supabase, "assistant", AGENT_PRICING.baseRunAssistantCredits);
  if (claim.state === "claimed") claim.bindReservation(charge.reservationId);
  if (charge.result === "limited") {
    await settleClaim(false);
    return NextResponse.json(accountCreditLimitBody("study-assistant credits"), { status: 429 });
  }
  if (charge.result === "unavailable") {
    await settleClaim(false);
    return NextResponse.json({ error: "Eddy is temporarily unavailable. Please try again shortly." }, { status: 503 });
  }

  try {
    const outcome = await runAgentHarness({
      model: geminiAgentModel(apiKey, () => deadline.attemptTimeoutMs(30_000)),
      snapshot,
      memory: usableMemory,
      goal: parsed.data.goal,
      budgetAssistantCredits: parsed.data.budgetAssistantCredits,
      signal: deadline.signal,
    });
    // Exact accounting: one decision function (agent.ts) governs
    // refund vs charge-stands for failure/timeout/abort/escalation/
    // budget refusal, so route behaviour and student copy agree.
    const decision = agentChargeDecision(outcome);
    if (decision.refundBase) {
      const refunded = await refundAiRequestUnits(
        supabase, "assistant", AGENT_PRICING.baseRunAssistantCredits, charge.reservationId);
      logServerEvent("warn", "agent.refunded", { route: "/api/agent", refunded, status: outcome.status });
    }
    // Observability without content: status/steps/costs only.
    logServerEvent("info", "agent.run", {
      route: "/api/agent", status: outcome.status, steps: outcome.steps,
      proposals: outcome.proposals.length,
      proposedDocument: outcome.credits.proposedDocument,
    });
    // A refunded run delivered nothing, so an honest retry reusing the
    // idempotency key may run; a delivered run settles as completed.
    await settleClaim(!decision.refundBase);
    return NextResponse.json(outcome, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    await settleClaim(false);
    await refundAiRequestUnits(supabase, "assistant", AGENT_PRICING.baseRunAssistantCredits, charge.reservationId);
    void reportServerError("agent.failed", error, { route: "/api/agent" });
    if (deadline.signal.aborted) {
      const failure = deadlineFailureBody(deadline, "The base charge was refunded.");
      return NextResponse.json(failure.body, { status: failure.status });
    }
    return NextResponse.json(
      { error: "Eddy couldn’t run, so the base charge was refunded. Please try again in a moment." },
      { status: 502 });
  }
}

export async function POST(request: NextRequest) {
  const deadline = createRouteDeadline(request.signal, API_ROUTE_BUDGETS_MS.agent);
  try {
    return await handlePost(request, deadline);
  } finally {
    deadline.dispose();
  }
}
