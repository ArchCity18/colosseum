import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  AGENT_METRIC_FIELDS, agentEnabled, agentErrorClass,
  buildAgentRunMetric, eddyApprovalRevoked, latencyBucket,
  liveEvalGuard, LIVE_EVAL_CEILINGS,
} from "./agent-ops";
import { verifyApproval } from "./agent-approval";

/**
 * Stage 5 proof tests: kill-switch parsing + proposal revocation,
 * content-free structured metrics, and the live-eval cost guard.
 * Route behaviour is pinned at the seam (order of checks) the same
 * way earlier stages pin charge/refund, because route handlers need
 * a signed-in Supabase session to execute.
 */

const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");

test("kill switch: tolerant parsing, fail-closed on typos", () => {
  for (const value of [undefined, "", "  ", "true", "TRUE", "1", "yes", "on", "enabled"]) {
    assert.equal(agentEnabled({ AGENT_ENABLED: value }), true, JSON.stringify(value));
  }
  for (const value of ["false", "FALSE", " false ", "0", "no", "off", "OFF", "disabled"]) {
    assert.equal(agentEnabled({ AGENT_ENABLED: value }), false, JSON.stringify(value));
  }
  // The audit bug: only exact "false" disabled. A typo now fails
  // closed instead of silently leaving Eddy on.
  for (const value of ["flase", "disable", "kill", "2"]) {
    assert.equal(agentEnabled({ AGENT_ENABLED: value }), false, JSON.stringify(value));
  }
  assert.equal(agentEnabled({}), true);
});

test("kill switch revokes issued spend proposals, direct use unaffected", () => {
  const off = { AGENT_ENABLED: "off" };
  const on = { AGENT_ENABLED: "true" };
  assert.equal(eddyApprovalRevoked("abc123hash", off), true);
  assert.equal(eddyApprovalRevoked("abc123hash", on), false);
  assert.equal(eddyApprovalRevoked(null, off), false);
  assert.equal(eddyApprovalRevoked(undefined, off), false);
  assert.equal(eddyApprovalRevoked("", off), false);
});

test("routes refuse before claim/charge when killed (seam order)", () => {
  const agent = read("../app/api/agent/route.ts");
  assert.ok(agent.indexOf("agentEnabled()") < agent.indexOf("consumeAiRequestUnits("),
    "agent route checks kill switch before charging");
  assert.match(agent, /AGENT_DISABLED_BODY/);

  const approval = read("../app/api/agent/approval/route.ts");
  assert.match(approval, /body\.action === "claim" && !agentEnabled\(\)/);
  assert.ok(approval.indexOf("agentEnabled()") < approval.indexOf("claimDurableIdempotency("),
    "approval claim refused before the server claim");
  // Settle is not gated: an in-flight claim can always release.
  assert.doesNotMatch(approval, /body\.action === "settle" && !agentEnabled/);

  for (const route of ["study-set", "textbook", "assistant"]) {
    const source = read(`../app/api/${route}/route.ts`);
    assert.match(source, /eddyApprovalRevoked\(request\.headers\.get\(EDDY_APPROVAL_HEADER\)\)/, route);
    assert.ok(source.indexOf("eddyApprovalRevoked") < source.indexOf("consumeAiRequestUnits("),
      `${route}: revocation before charge`);
    assert.ok(source.indexOf("eddyApprovalRevoked") < source.indexOf("claimDurableIdempotency("),
      `${route}: revocation before idempotency claim`);
  }

  const panel = read("../components/agent-panel.tsx");
  assert.match(panel, /"x-eddy-approval": approvalHeaderValue\(proposal\)/);
  assert.match(panel, /setAgentDisabled\(true\)/);
  assert.match(panel, /revoked=\{agentDisabled\}/);
});

test("expired proposals refuse execution (verifyApproval)", () => {
  const proposal = {
    id: "p1", kind: "create-tasks", label: "x", costAssistant: 0,
    costDocument: 0, ownerId: "user-1",
    issuedAt: "2027-01-01T00:00:00.000Z",
    expiresAt: "2027-01-01T00:15:00.000Z",
    approvalHash: "0".repeat(64), provenance: "goal" as const, tasks: [],
  };
  const check = verifyApproval(
    proposal, "user-1", [], new Date("2027-01-01T00:16:00.000Z"));
  assert.equal(check.ok, false);
  if (!check.ok) assert.equal(check.reason, "expired");
});

test("metric record: exact pinned fields, no content can land", () => {
  const metric = buildAgentRunMetric({
    runId: "123e4567-e89b-42d3-a456-426614174000",
    stage: "harness", status: "failed", errorClass: "provider-limit",
    model: "gemini-3.5-flash-lite", modelAttempts: 3, steps: 2,
    toolSuccesses: 1, proposalCount: 1, proposedAssistant: 3,
    proposedDocument: 0, baseCharged: 0, chargeOutcome: "refunded",
    latencyMs: 12_345, degraded: true, confidence: "low",
    citationCount: 2, budgetCredits: 5,
  });
  assert.deepEqual(Object.keys(metric).sort(), AGENT_METRIC_FIELDS);
  assert.equal(metric.latencyBucket, "5-15s");
  assert.equal(metric.errorClass, "provider-limit");
  // Hostile/free-text values are allowlisted away, never echoed.
  const hostile = buildAgentRunMetric({
    runId: "goal text with spaces and secrets",
    stage: "harness", status: "my secret goal" as never,
    errorClass: "document markdown here", model: "x; DROP TABLE",
    chargeOutcome: "refunded", latencyMs: -5, confidence: "surely",
  });
  const flat = JSON.stringify(hostile);
  for (const leak of ["secret", "markdown", "DROP", "surely"]) {
    assert.ok(!flat.includes(leak), `metric leaked ${leak}`);
  }
  assert.equal(hostile.runId, "unknown");
  assert.equal(hostile.status, "error");
  assert.equal(hostile.model, "none");
  assert.equal(hostile.latencyBucket, "unknown");
});

test("latency buckets and error-class reconstruction", () => {
  assert.equal(latencyBucket(0), "lt1s");
  assert.equal(latencyBucket(999), "lt1s");
  assert.equal(latencyBucket(1_000), "1-5s");
  assert.equal(latencyBucket(59_999), "30-60s");
  assert.equal(latencyBucket(60_000), "gte60s");
  assert.equal(agentErrorClass({ status: "completed" }), "none");
  assert.equal(agentErrorClass({ status: "step-cap" }), "step-cap");
  assert.equal(agentErrorClass({
    status: "failed",
    audit: [{ action: "model-failed", detail: "step 2 provider-limit 429" }],
  }), "provider-limit");
  assert.equal(agentErrorClass({
    status: "failed",
    audit: [{ action: "model-failed", detail: "step 1 timeout" }],
  }), "timeout");
  assert.equal(agentErrorClass({ status: "failed", audit: [] }), "unknown");
});

test("live-eval guard: opt-in + key + explicit caps, never CI", () => {
  const good = {
    EDDY_LIVE_EVAL: "1", GEMINI_API_KEY: "test-key",
    EDDY_LIVE_EVAL_MAX_RUNS: "2", EDDY_LIVE_EVAL_MAX_CREDITS: "4",
    EDDY_LIVE_EVAL_MAX_TOKENS: "20000",
  };
  assert.deepEqual(liveEvalGuard(good),
    { ok: true, maxRuns: 2, maxCredits: 4, maxTokens: 20_000 });
  const refusals: [Record<string, string>, RegExp][] = [
    [{}, /opt in/],
    [{ ...good, EDDY_LIVE_EVAL: "0" }, /opt in/],
    [{ ...good, GEMINI_API_KEY: "" }, /GEMINI_API_KEY/],
    [{ EDDY_LIVE_EVAL: "1", GEMINI_API_KEY: "k" }, /explicit caps/],
    [{ ...good, EDDY_LIVE_EVAL_MAX_RUNS: "0" }, /explicit caps/],
    [{ ...good, EDDY_LIVE_EVAL_MAX_TOKENS: "-1" }, /explicit caps/],
    [{ ...good, EDDY_LIVE_EVAL_MAX_RUNS: "2.5" }, /explicit caps/],
    [{ ...good, EDDY_LIVE_EVAL_MAX_RUNS: String(LIVE_EVAL_CEILINGS.maxRuns + 1) }, /ceilings/],
    [{ ...good, EDDY_LIVE_EVAL_MAX_CREDITS: "999" }, /ceilings/],
    [{ ...good, CI: "true" }, /never run in CI/],
  ];
  for (const [env, pattern] of refusals) {
    const guard = liveEvalGuard(env);
    assert.equal(guard.ok, false, JSON.stringify(env));
    if (!guard.ok) assert.match(guard.reason, pattern);
  }
});

test("live eval is opt-in only: not in test/eval defaults or CI", () => {
  const pkg = JSON.parse(read("../../package.json")) as {
    scripts: Record<string, string>;
  };
  assert.equal(pkg.scripts["eval:agent:live"], "tsx scripts/eddy-live-eval.ts");
  assert.ok(!pkg.scripts.test.includes("live"), "npm test must not run live eval");
  assert.ok(!pkg.scripts["eval:agent"].includes("live"),
    "fake-model evals remain the default");
  const ci = read("../../.github/workflows/ci.yml");
  assert.ok(!ci.includes("eddy-live-eval") && !ci.includes("EDDY_LIVE_EVAL"),
    "CI must never run the live eval");
  const script = read("../../scripts/eddy-live-eval.ts");
  assert.match(script, /liveEvalGuard\(process\.env\)/);
  assert.match(script, /token cap/);
});
