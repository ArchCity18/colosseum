import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { consumeAiRequestUnits, refundAiRequestUnits } from "@/lib/ai-rate-limit";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { reportServerError, logServerEvent } from "@/lib/observability";
import { AGENT_PRICING } from "@/lib/agent-knowledge";
import {
  agentChargeDecision, agentSettingsResult, detectAgentSettingsIntent,
  runAgentHarness,
} from "@/lib/agent";
import { parseAgentSnapshot } from "@/lib/agent-snapshot";
import {
  AGENT_DISABLED_BODY, agentEnabled, agentErrorClass,
  buildAgentRunMetric, type AgentChargeOutcome, type AgentMetricStage,
} from "@/lib/agent-ops";
import { parseAgentMemory } from "@/lib/agent-memory";
import { geminiAgentModel } from "@/lib/agent-server";
import { signApproval } from "@/lib/agent-approval-server";
import { accountCreditLimitBody } from "@/lib/ai-credits";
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
  // One structured metric per run (Stage 5): stage/error-class/
  // model/steps/charge/latency only — buildAgentRunMetric has no
  // free-text field, so goal/document/label text cannot be logged.
  const runId = crypto.randomUUID();
  const startedAt = Date.now();
  const metric = (stage: AgentMetricStage, status: string,
    chargeOutcome: AgentChargeOutcome, extra: Record<string, unknown> = {}) => {
    logServerEvent("info", "agent.run", {
      route: "/api/agent",
      ...buildAgentRunMetric({
        runId, stage, status, chargeOutcome,
        latencyMs: Date.now() - startedAt, ...extra,
      } as Parameters<typeof buildAgentRunMetric>[0]),
    });
  };
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request couldn’t be verified. Refresh and try again." }, { status: 403 });
  }
  const keyRefusal = idempotencyKeyRefusal(request.headers.get("idempotency-key"));
  if (keyRefusal) return NextResponse.json(keyRefusal.body, { status: keyRefusal.status });
  if (!agentEnabled()) {
    // Kill switch: refused before auth/charge; no credits move.
    metric("disabled", "disabled", "no-charge", { errorClass: "disabled" });
    return NextResponse.json(AGENT_DISABLED_BODY, { status: 503 });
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

  const read = await readJsonBody(request, API_BODY_CAPS.agent, deadline.signal);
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

  // Settings intent is a free UI action: never charge, never claim
  // an idempotency key, never reach the model/propose_memory.
  const settingsIntent = detectAgentSettingsIntent(parsed.data.goal);
  if (settingsIntent) {
    metric("settings", "settings", "no-charge", { errorClass: "none" });
    return NextResponse.json(agentSettingsResult(settingsIntent, memory?.consent),
      { headers: { "Cache-Control": "private, no-store" } });
  }

  if (parsed.data.budgetAssistantCredits < AGENT_PRICING.baseRunAssistantCredits) {
    metric("budget", "refused-budget", "no-charge", {
      errorClass: "budget", budgetCredits: parsed.data.budgetAssistantCredits,
    });
    return NextResponse.json({
      status: "refused-budget",
      answer: `An agent run costs ${AGENT_PRICING.baseRunAssistantCredits} assistant credits (read tools and plan included). Nothing ran and nothing was charged.`,
      proposals: [], audit: [], steps: 0,
      credits: { baseAssistant: 0, proposedAssistant: 0, proposedDocument: 0 },
      gapTopic: null, deepLinks: [], citations: [], confidence: "low", loop: [], escalation: null,
    }, { headers: { "Cache-Control": "private, no-store" } });
  }

  // Mandatory payload-bound claim before charging: a retry reusing
  // the same key+payload never charges twice; same key with a
  // different goal/budget/snapshot/memory is a 409 conflict.
  const claim = await claimDurableIdempotency(
    supabase, "agent", request.headers.get("idempotency-key"),
    hashIdempotencyPayload("agent", {
      goal: parsed.data.goal,
      budgetAssistantCredits: parsed.data.budgetAssistantCredits,
      snapshot,
      memory: usableMemory ?? null,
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
  const charge = await consumeAiRequestUnits(supabase, "assistant", AGENT_PRICING.baseRunAssistantCredits);
  if (claim.state === "claimed") claim.bindReservation(charge.reservationId);
  if (charge.result === "limited") {
    metric("charge", "limited", "no-charge", {
      errorClass: "account-limit", budgetCredits: parsed.data.budgetAssistantCredits,
    });
    await settleClaim("released", 429, "credit_limited", 0);
    return NextResponse.json(accountCreditLimitBody("study-assistant credits"), { status: 429 });
  }
  if (charge.result === "unavailable") {
    metric("charge", "unavailable", "no-charge", {
      errorClass: "charge-unavailable", budgetCredits: parsed.data.budgetAssistantCredits,
    });
    await settleClaim("released", 503, "charge_unavailable", 0);
    return NextResponse.json({ error: "Eddy is temporarily unavailable. Please try again shortly." }, { status: 503 });
  }

  const modelAttempts: string[] = [];
  try {
    const outcome = await runAgentHarness({
      model: geminiAgentModel(apiKey, () => deadline.attemptTimeoutMs(30_000),
        (model) => modelAttempts.push(model)),
      snapshot,
      memory: usableMemory,
      goal: parsed.data.goal,
      budgetAssistantCredits: parsed.data.budgetAssistantCredits,
      signal: deadline.signal,
    });
    // Exact accounting: one decision function (agent.ts) governs
    // refund vs charge-stands for failure/timeout/abort/escalation/
    // budget refusal, so route behaviour and student copy agree.
    const decision = agentChargeDecision({
      status: outcome.status, toolSuccesses: outcome.toolSuccesses,
      proposalCount: outcome.proposals.length, answer: outcome.answer, degraded: outcome.degraded,
    });
    let refundConfirmed = false;
    if (decision.refundBase) {
      const refunded = await refundAiRequestUnits(
        supabase, "assistant", AGENT_PRICING.baseRunAssistantCredits, charge.reservationId);
      refundConfirmed = refunded >= AGENT_PRICING.baseRunAssistantCredits;
      logServerEvent("warn", refundConfirmed ? "agent.refunded" : "agent.refund_failed",
        { route: "/api/agent", refunded, status: outcome.status });
      if (refundConfirmed) {
        outcome.credits.baseAssistant = 0;
        outcome.credits.refundStatus = "refunded";
      } else {
        // Never claim a refund the database did not confirm.
        outcome.credits.baseAssistant = AGENT_PRICING.baseRunAssistantCredits;
        outcome.credits.refundStatus = "refund-failed";
        outcome.answer = outcome.answer
          .replace(/the base charge is refunded/gi, "the base charge could not be refunded automatically")
          .replace(/nothing was charged/gi, "the base charge still stands")
          + `\n\nThe ${AGENT_PRICING.baseRunAssistantCredits}-credit base charge could not be refunded automatically, so it still stands. Please contact support with this run's time if it does not clear.`;
        void reportServerError("agent.refund_failed", new Error("agent refund not confirmed"),
          { route: "/api/agent", status: outcome.status });
      }
    } else {
      outcome.credits.refundStatus = "not-needed";
    }
    // Server-issue every proposal (Stage E): HMAC over
    // hash+kind+owner+expiry. Unsigned proposals (secret unset)
    // cannot execute -- claim/spend routes fail closed.
    for (const proposal of outcome.proposals) {
      proposal.approvalSignature = signApproval({
        approvalHash: proposal.approvalHash,
        kind: proposal.kind,
        ownerId: data.user.id,
        expiresAt: proposal.expiresAt,
      }) ?? undefined;
    }
    metric("harness", outcome.status,
      decision.refundBase
        ? (refundConfirmed ? "refunded" : "refund-failed")
        : "charged", {
        errorClass: decision.refundBase && !refundConfirmed
          ? "refund-failed" : agentErrorClass(outcome),
        model: modelAttempts[modelAttempts.length - 1],
        modelAttempts: modelAttempts.length,
        steps: outcome.steps, toolSuccesses: outcome.toolSuccesses,
        proposalCount: outcome.proposals.length,
        proposedAssistant: outcome.credits.proposedAssistant,
        proposedDocument: outcome.credits.proposedDocument,
        baseCharged: outcome.credits.baseAssistant,
        degraded: outcome.degraded === true,
        confidence: outcome.confidence,
        citationCount: outcome.citations.length,
        budgetCredits: parsed.data.budgetAssistantCredits,
      });
    // A confirmed-refunded run delivered nothing, so an honest retry
    // reusing the key may run (released). If the refund failed, the
    // charge stands and the key stays terminal so a retry cannot
    // charge a second time for the same attempt.
    await settleClaim(
      decision.refundBase
        ? (refundConfirmed ? "released" : "failed_charge_stands")
        : "delivered",
      200, outcome.status.replace(/-/g, "_"),
      outcome.credits.baseAssistant);
    return NextResponse.json(outcome, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    const refunded = await refundAiRequestUnits(
      supabase, "assistant", AGENT_PRICING.baseRunAssistantCredits, charge.reservationId);
    const refundConfirmed = refunded >= AGENT_PRICING.baseRunAssistantCredits;
    // Unconfirmed refund: the charge stands, so retrying the same
    // key cannot double-charge; confirmed refund frees an honest retry.
    await settleClaim(
      refundConfirmed ? "released" : "failed_charge_stands",
      undefined, "route_error",
      refundConfirmed ? 0 : AGENT_PRICING.baseRunAssistantCredits);
    metric("route", "error", refundConfirmed ? "refunded" : "refund-failed", {
      errorClass: refundConfirmed ? "route-error" : "refund-failed",
      model: modelAttempts[modelAttempts.length - 1],
      modelAttempts: modelAttempts.length,
      baseCharged: refundConfirmed ? 0 : AGENT_PRICING.baseRunAssistantCredits,
      budgetCredits: parsed.data.budgetAssistantCredits,
    });
    void reportServerError("agent.failed", error, { route: "/api/agent" });
    const chargeNote = refundConfirmed
      ? "The base charge was refunded."
      : `The ${AGENT_PRICING.baseRunAssistantCredits}-credit base charge could not be refunded automatically, so it still stands. Please contact support with this run's time if it does not clear.`;
    if (deadline.signal.aborted) {
      const failure = deadlineFailureBody(deadline, chargeNote);
      return NextResponse.json(
        { ...failure.body, refundStatus: refundConfirmed ? "refunded" : "refund-failed" },
        { status: failure.status });
    }
    return NextResponse.json(
      { error: `Eddy couldn’t run. ${chargeNote} Please try again in a moment.`,
        refundStatus: refundConfirmed ? "refunded" : "refund-failed" },
      { status: 502 });
  }
}

export async function POST(request: NextRequest) {
  const deadline = createRouteDeadline(request.signal, API_ROUTE_BUDGETS_MS.agent);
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
