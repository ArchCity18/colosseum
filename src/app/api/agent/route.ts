import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { consumeAiRequestUnits, refundAiRequestUnits } from "@/lib/ai-rate-limit";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { reportServerError, logServerEvent } from "@/lib/observability";
import { AGENT_PRICING } from "@/lib/agent-knowledge";
import { agentEnabled, parseAgentSnapshot, runAgentHarness } from "@/lib/agent";
import { parseAgentMemory } from "@/lib/agent-memory";
import { geminiAgentModel } from "@/lib/agent-server";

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

export async function POST(request: NextRequest) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request couldn’t be verified. Refresh and try again." }, { status: 403 });
  }
  if (!agentEnabled()) {
    return NextResponse.json(
      { error: "Agent mode is turned off right now. The study assistant still works as normal.", agentDisabled: true },
      { status: 503 });
  }
  const supabase = await createClient(request);
  if (!supabase) return NextResponse.json({ error: "Sign-in service is not configured." }, { status: 503 });
  const { data, error: authError } = await supabase.auth.getUser();
  if (authError || !data.user) {
    return NextResponse.json({ error: "Please sign in again to use Agent mode." }, { status: 401 });
  }
  if (requestBearerNeedsMfa(request, data.user)) {
    return NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 });
  }
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 640 * 1024) {
    return NextResponse.json({ error: "That workspace snapshot is too large for one agent run." }, { status: 413 });
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return NextResponse.json({ error: "Agent mode is not configured yet." }, { status: 503 });

  let raw: unknown;
  try { raw = await request.json(); } catch {
    return NextResponse.json({ error: "The request wasn’t readable. Please try again." }, { status: 400 });
  }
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

  const charge = await consumeAiRequestUnits(supabase, "assistant", AGENT_PRICING.baseRunAssistantCredits);
  if (charge.result === "limited") {
    return NextResponse.json({ error: "You’ve reached the study assistant’s hourly limit. Please try again later." }, { status: 429 });
  }
  if (charge.result === "unavailable") {
    return NextResponse.json({ error: "Agent mode is temporarily unavailable. Please try again shortly." }, { status: 503 });
  }

  try {
    const outcome = await runAgentHarness({
      model: geminiAgentModel(apiKey),
      snapshot,
      memory: usableMemory,
      goal: parsed.data.goal,
      budgetAssistantCredits: parsed.data.budgetAssistantCredits,
    });
    if ((outcome.status === "failed" || outcome.status === "escalated") && outcome.toolSuccesses === 0) {
      const refunded = await refundAiRequestUnits(
        supabase, "assistant", AGENT_PRICING.baseRunAssistantCredits, charge.reservationId);
      logServerEvent("warn", "agent.refunded", { route: "/api/agent", refunded });
    }
    // Observability without content: status/steps/costs only.
    logServerEvent("info", "agent.run", {
      route: "/api/agent", status: outcome.status, steps: outcome.steps,
      proposals: outcome.proposals.length,
      proposedDocument: outcome.credits.proposedDocument,
    });
    return NextResponse.json(outcome, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    await refundAiRequestUnits(supabase, "assistant", AGENT_PRICING.baseRunAssistantCredits, charge.reservationId);
    void reportServerError("agent.failed", error, { route: "/api/agent" });
    return NextResponse.json(
      { error: "The agent couldn’t run, so the base charge was refunded. Please try again in a moment." },
      { status: 502 });
  }
}
