import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { logServerEvent } from "@/lib/observability";
import {
  API_BODY_CAPS, API_ROUTE_BUDGETS_MS, bodyTooLargeBody,
  createRouteDeadline, deadlineFailureBody, readJsonBody,
  type RouteDeadline,
} from "@/lib/api-reliability";
import {
  claimDurableIdempotency, hashIdempotencyPayload, settleDurableIdempotency,
} from "@/lib/durable-idempotency";
import { approvalClaimKey, LOCAL_APPROVAL_KINDS } from "@/lib/agent-approval";
import { verifyApprovalSignature } from "@/lib/agent-approval-server";
import {
  AGENT_DISABLED_BODY, agentEnabled, buildAgentRunMetric,
} from "@/lib/agent-ops";

export const runtime = "nodejs";

/**
 * Server-side consumption for local Eddy approvals (audit Stage 3).
 *
 * Spend proposals already claim durably in their downstream route
 * via a deterministic approval-derived idempotency key. Local
 * proposals (create-tasks, memory) execute in the browser, where
 * the only ledger was the capped, per-device audit log — evictable
 * and racy across tabs/devices. This route claims the approval
 * hash in Postgres (scope 'eddy-approval', migration 0030) BEFORE
 * the browser executes, and settles it after: completed retains
 * the row 24 hours, failed (definite no-effect failure) releases
 * it for an honest retry of the same card. A second tab/device
 * claiming the same approval gets duplicate_in_flight/completed
 * and must not execute.
 *
 * Fail closed: if the claim RPC is missing or errors (migration
 * drift), this route refuses with 503 and the panel executes
 * nothing. Apply 0031 before merging this change so production
 * never sees that state. No credits are involved.
 *
 * The claim key is derived server-side from the approval hash;
 * the client cannot choose keys, scopes, or another account (the
 * RPC scopes to auth.uid() and checks MFA). Only the hash, kind
 * and expiry cross the wire — never task/topic/correction text.
 */

const claimSchema = z.strictObject({
  action: z.literal("claim"),
  approvalHash: z.string().regex(/^[0-9a-f]{64}$/),
  kind: z.enum(LOCAL_APPROVAL_KINDS),
  ownerId: z.string().min(1).max(128),
  expiresAt: z.string().max(60),
  // Server issuance proof (Stage E): HMAC from the agent route.
  signature: z.string().regex(/^[0-9a-f]{64}$/),
});
const settleSchema = z.strictObject({
  action: z.literal("settle"),
  approvalHash: z.string().regex(/^[0-9a-f]{64}$/),
  claimToken: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
  outcome: z.enum(["completed", "failed"]),
});
const requestSchema = z.discriminatedUnion("action", [claimSchema, settleSchema]);

const NO_STORE = { headers: { "Cache-Control": "private, no-store" } };

async function handlePost(request: NextRequest, deadline: RouteDeadline) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request couldn’t be verified. Refresh and try again." }, { status: 403 });
  }
  const supabase = await createClient(request);
  if (!supabase) return NextResponse.json({ error: "Sign-in service is not configured." }, { status: 503 });
  const { data, error: authError } = await supabase.auth.getUser();
  if (authError || !data.user) {
    return NextResponse.json({ error: "Please sign in again to approve this." }, { status: 401 });
  }
  if (requestBearerNeedsMfa(request, data.user)) {
    return NextResponse.json({ error: "Complete your two-step verification first.", code: "mfa_required" }, { status: 403 });
  }
  const read = await readJsonBody(request, API_BODY_CAPS.agentApproval, deadline.signal);
  if (!read.ok) {
    if (read.kind === "too_large") {
      return NextResponse.json(
        bodyTooLargeBody("That approval request is too large.", read.maxBytes),
        { status: 413 });
    }
    return NextResponse.json({ error: "The request wasn’t readable. Please try again." }, { status: 400 });
  }
  const parsed = requestSchema.safeParse(read.value);
  if (!parsed.success) {
    return NextResponse.json({ error: "That approval request wasn’t valid. Ask Eddy again for a fresh proposal." }, { status: 400 });
  }
  if (deadline.signal.aborted) {
    const failure = deadlineFailureBody(deadline, "Nothing ran.");
    return NextResponse.json(failure.body, { status: failure.status });
  }
  const body = parsed.data;
  const key = approvalClaimKey(body.approvalHash);
  const approvalMetric = (status: string, errorClass: string) => {
    logServerEvent("info", "agent.run", {
      route: "/api/agent/approval",
      ...buildAgentRunMetric({
        runId: crypto.randomUUID(), stage: "approval", status,
        errorClass, chargeOutcome: "no-charge", latencyMs: 0,
        proposalCount: 1,
      }),
    });
  };
  // Kill switch revokes already-issued local proposals: a claim is
  // refused (nothing executes, nothing charged) while Eddy is off.
  // Settle stays allowed so an in-flight claim can always release.
  if (body.action === "claim" && !agentEnabled()) {
    approvalMetric("revoked-disabled", "disabled");
    return NextResponse.json(AGENT_DISABLED_BODY, { status: 503, ...NO_STORE });
  }

  if (body.action === "settle") {
    const settled = await settleDurableIdempotency(
      supabase, "eddy-approval", key, body.claimToken,
      body.outcome === "completed" ? "delivered" : "released",
      { status: 200, code: body.outcome === "completed" ? "approved" : "released", netCreditsCharged: 0 });
    if (!settled.ok) {
      logServerEvent("warn", "agent.approval_settle_failed",
        { route: "/api/agent/approval", reason: settled.reason, outcome: body.outcome });
      return NextResponse.json(
        { error: "That approval could not be recorded. It still cannot run again before it expires.",
          code: "approval_settle_unavailable" },
        { status: 503, ...NO_STORE });
    }
    return NextResponse.json({ ok: true }, NO_STORE);
  }

  // Claim. The proposal must belong to the session account and be
  // inside its TTL; a forged far-future expiry is refused so a
  // claim lease can never outlive a real proposal window by much.
  if (body.ownerId !== data.user.id) {
    return NextResponse.json(
      { error: "This approval was issued for a different account, so nothing ran.", code: "approval_owner_mismatch" },
      { status: 403, ...NO_STORE });
  }
  const expiresMs = Date.parse(body.expiresAt);
  const nowMs = Date.now();
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    approvalMetric("revoked-expired", "expired");
    return NextResponse.json(
      { error: "This approval has expired, so nothing ran. Ask Eddy again for a fresh proposal.", code: "approval_expired" },
      { status: 410, ...NO_STORE });
  }
  // Forged hashes die here, before any DB claim can be burned.
  if (!verifyApprovalSignature(
    { approvalHash: body.approvalHash, kind: body.kind,
      ownerId: data.user.id, expiresAt: body.expiresAt },
    body.signature,
  )) {
    approvalMetric("revoked-expired", "expired");
    return NextResponse.json(
      { error: "This approval could not be verified as issued by Colosseum, so nothing ran. Ask Eddy again for a fresh proposal.", code: "approval_unverified" },
      { status: 403, ...NO_STORE });
  }
  if (expiresMs > nowMs + 20 * 60_000) {
    return NextResponse.json(
      { error: "That approval request wasn’t valid. Ask Eddy again for a fresh proposal.", code: "approval_invalid" },
      { status: 400, ...NO_STORE });
  }

  const claim = await claimDurableIdempotency(
    supabase, "eddy-approval", key,
    hashIdempotencyPayload("eddy-approval", {
      approvalHash: body.approvalHash,
      kind: body.kind,
      expiresAt: body.expiresAt,
    }));
  switch (claim.state) {
    case "claimed":
      approvalMetric("claimed", "none");
      if (!claim.claimToken) {
        await claim.settle("released", { netCreditsCharged: 0 });
        logServerEvent("warn", "agent.approval_claim_unavailable",
          { route: "/api/agent/approval", reason: "pre-migration" });
        return NextResponse.json(
          { error: "Approvals can’t be confirmed safely right now, so nothing ran. Please try again shortly.",
            code: "approval_claim_unavailable" },
          { status: 503, ...NO_STORE });
      }
      return NextResponse.json(
        { state: "claimed", claimToken: claim.claimToken }, NO_STORE);
    case "duplicate_in_flight":
      return NextResponse.json(
        { error: "This approval is already being used in another tab or device, so it cannot run again here.",
          code: "approval_in_flight" },
        { status: 409, ...NO_STORE });
    case "payload_conflict":
      return NextResponse.json(
        { error: "This approval was already used for a different action, so it cannot run again. Ask Eddy again if you want it repeated.",
          code: "approval_already_used" },
        { status: 409, ...NO_STORE });
    case "duplicate_completed":
      return NextResponse.json(
        { error: "This approval was already used, so it cannot run again. Ask Eddy again if you want it repeated.",
          code: "approval_already_used" },
        { status: 409, ...NO_STORE });
    case "rate_limited":
      return NextResponse.json(
        { error: "Too many approvals are being tracked for your account right now. Wait a little, then try again — nothing ran.",
          code: "approval_rate_limited" },
        { status: 429, ...NO_STORE });
    case "forbidden":
      return NextResponse.json(
        { error: "Please complete MFA verification, then try again.", code: "mfa_required" },
        { status: 403, ...NO_STORE });
    default:
      logServerEvent("warn", "agent.approval_claim_unavailable",
        { route: "/api/agent/approval", reason: claim.state });
      return NextResponse.json(
        { error: "This approval couldn’t be checked safely, so nothing ran. Please try again shortly.",
          code: "approval_claim_unavailable" },
        { status: 503, ...NO_STORE });
  }
}

export async function POST(request: NextRequest) {
  const deadline = createRouteDeadline(request.signal, API_ROUTE_BUDGETS_MS.agentApproval);
  try {
    return await handlePost(request, deadline);
  } finally {
    deadline.dispose();
  }
}
