import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  runAgentHarness, type AgentModel, type AgentSnapshot,
} from "./agent";
import {
  approvalClaimKey, computeApprovalHash, minimiseAuditDetail,
  proposalAuditDetail, verifyApproval,
} from "./agent-approval";
import {
  AGENT_GAP_TOPIC, EMPTY_AGENT_MEMORY, parseAgentMemory, recordGap,
  type AgentMemory,
} from "./agent-memory";
import {
  claimDurableIdempotency, hashIdempotencyPayload,
  settleDurableIdempotency, type IdempotencyRpc,
} from "./durable-idempotency";
import { parseWorkspaceData } from "./local-workspace";

/**
 * Eddy audit fix Stage 3 — approval integrity.
 * Adversarial cases: provenance stripping, cross-tab replay,
 * audit-log eviction, audit/gap content minimisation, and the
 * pre-migration fail-closed claim. Scripted fake model + fake
 * RPC modelling the Postgres unique-row semantics; the SQL
 * smoke (supabase/tests/eddy_approval_smoke.sql) proves the
 * real RPC behaviour on replay.
 */

const now = new Date("2027-01-02T02:00:00.000Z");
const PAYLOAD = hashIdempotencyPayload("eddy-approval", { approvalHash: "x" });
const snapshot: AgentSnapshot = {
  ownerId: "user-1",
  courses: [{ name: "DBMS", code: "IT301" }],
  documents: [{
    path: "user-1/dbms.pdf", course: "DBMS", displayName: "Secret Slides",
    markdown: "# Triggers\nA trigger fires automatically on insert.",
  }],
  decks: [], quizzes: [], textbooks: [], tasks: [],
  confidence: { certainWrong: 0, total: 0 },
};
const consentMemory: AgentMemory = { ...EMPTY_AGENT_MEMORY, consent: true };
const scripted = (turns: Awaited<ReturnType<AgentModel>>[]): AgentModel => {
  let index = 0;
  return async () => turns[Math.min(index++, turns.length - 1)];
};
async function proposeAfterMaterials() {
  return runAgentHarness({
    model: scripted([
      { toolCalls: [{ name: "search_documents", args: { query: "triggers" } }] },
      { text: "Proposing.", toolCalls: [
        { name: "create_tasks", args: { tasks: [
          { title: "Revise secret topic", course: "DBMS", dueAt: "2027-01-03" },
        ] } },
        { name: "council_explain", args: { topic: "secret council topic" } },
        { name: "propose_memory", args: { kind: "correction", text: "I prefer my private correction style" } },
      ] },
    ]),
    snapshot, memory: consentMemory, goal: "Help me revise",
    budgetAssistantCredits: 10, now,
  });
}

test("stage3: provenance is bound into the v2 hash — stripping the warning fails", async () => {
  const outcome = await proposeAfterMaterials();
  assert.equal(outcome.proposals.length, 3);
  for (const proposal of outcome.proposals) {
    assert.equal(proposal.provenance, "after-materials");
    assert.deepEqual(verifyApproval(proposal, "user-1", [], now), { ok: true });
    // Adversarial: strip/flip provenance to hide the warning.
    const stripped = { ...proposal, provenance: "goal" as const };
    const check = verifyApproval(stripped, "user-1", [], now);
    assert.equal(check.ok, false, proposal.kind);
    if (!check.ok) assert.equal(check.reason, "hash-mismatch");
    assert.notEqual(computeApprovalHash(stripped), proposal.approvalHash);
    // Deleting provenance entirely also fails (no v1 acceptance).
    const deleted = { ...proposal } as Record<string, unknown>;
    delete deleted.provenance;
    assert.equal(
      verifyApproval(deleted as never, "user-1", [], now).ok, false, proposal.kind);
  }
});

/** Fake Postgres: one row per (scope, key_hash), fencing token. */
function fakeIdempotencyServer() {
  const rows = new Map<string, { state: string; token: string; payload: unknown }>();
  let seq = 0;
  const rpc: IdempotencyRpc = async (name, args) => {
    const id = `${args.p_scope}:${args.p_key_hash}`;
    if (name === "claim_api_idempotency") {
      const row = rows.get(id);
      if (row && (row.state === "claimed" || row.state === "completed")
          && row.payload !== args.p_payload_hash) {
        return { data: { state: "payload_conflict" }, error: null };
      }
      if (row?.state === "claimed") {
        return { data: { state: "duplicate_in_flight" }, error: null };
      }
      if (row?.state === "completed") {
        return {
          data: { state: "duplicate_completed", response_status: 200, response_code: "approved" },
          error: null,
        };
      }
      seq += 1;
      const token = `11111111-2222-3333-4444-${String(seq).padStart(12, "0")}`;
      rows.set(id, { state: "claimed", token, payload: args.p_payload_hash });
      return { data: { state: "claimed", claim_token: token }, error: null };
    }
    const row = rows.get(id);
    if (!row || row.token !== args.p_claim_token) {
      return { data: { ok: false, reason: "stale_token" }, error: null };
    }
    const mapped = args.p_outcome === "released" ? "failed" : "completed";
    if (row.state === mapped) {
      return { data: { ok: true, already_settled: true }, error: null };
    }
    if (row.state !== "claimed") {
      return { data: { ok: false, reason: "already_settled" }, error: null };
    }
    row.state = mapped;
    return { data: { ok: true }, error: null };
  };
  return rpc;
}

test("stage3: cross-tab replay — second claim refused in-flight and after completion", async () => {
  const outcome = await proposeAfterMaterials();
  const proposal = outcome.proposals[0]; // create-tasks (local)
  const rpc = fakeIdempotencyServer();
  const key = approvalClaimKey(proposal.approvalHash);
  // Both tabs pass local verification (neither has an audit entry).
  assert.equal(verifyApproval(proposal, "user-1", [], now).ok, true);
  const tabA = await claimDurableIdempotency(
    {} as never, "eddy-approval", key, PAYLOAD, rpc);
  assert.equal(tabA.state, "claimed");
  if (tabA.state !== "claimed") return;
  assert.equal(tabA.durable, true);
  assert.ok(tabA.claimToken);
  const tabB = await claimDurableIdempotency(
    {} as never, "eddy-approval", key, PAYLOAD, rpc);
  assert.equal(tabB.state, "duplicate_in_flight");
  // Tab A executes and settles completed from the second request.
  const settled = await settleDurableIdempotency(
    {} as never, "eddy-approval", key, tabA.claimToken as string, "delivered",
    { status: 200, code: "approved" }, rpc);
  assert.deepEqual(settled, { ok: true });
  const replay = await claimDurableIdempotency(
    {} as never, "eddy-approval", key, PAYLOAD, rpc);
  assert.equal(replay.state, "duplicate_completed");
});

test("stage3: audit eviction cannot replay — server row outlives the capped log", async () => {
  const outcome = await proposeAfterMaterials();
  const proposal = outcome.proposals[0];
  const rpc = fakeIdempotencyServer();
  const key = approvalClaimKey(proposal.approvalHash);
  const first = await claimDurableIdempotency(
    {} as never, "eddy-approval", key, PAYLOAD, rpc);
  if (first.state !== "claimed") assert.fail("expected claim");
  await settleDurableIdempotency(
    {} as never, "eddy-approval", key, first.claimToken as string, "delivered",
    { status: 200, code: "approved" }, rpc);
  // 200 newer audit entries evict the approved entry: the local
  // consumed list is now empty and local verification passes…
  const evictedConsumed: string[] = [];
  assert.equal(verifyApproval(proposal, "user-1", evictedConsumed, now).ok, true);
  // …but the server claim still refuses the replay.
  const replay = await claimDurableIdempotency(
    {} as never, "eddy-approval", key, PAYLOAD, rpc);
  assert.equal(replay.state, "duplicate_completed");
});

test("stage3: definite failure releases the claim; stale token settles nothing", async () => {
  const rpc = fakeIdempotencyServer();
  const key = approvalClaimKey("a".repeat(64));
  const first = await claimDurableIdempotency(
    {} as never, "eddy-approval", key, PAYLOAD, rpc);
  if (first.state !== "claimed") assert.fail("expected claim");
  const stale = await settleDurableIdempotency(
    {} as never, "eddy-approval", key,
    "99999999-8888-7777-6666-555555555555", "delivered", {}, rpc);
  assert.deepEqual(stale, { ok: false, reason: "refused" });
  const released = await settleDurableIdempotency(
    {} as never, "eddy-approval", key, first.claimToken as string, "released",
    { status: 200, code: "released" }, rpc);
  assert.deepEqual(released, { ok: true });
  const retry = await claimDurableIdempotency(
    {} as never, "eddy-approval", key, PAYLOAD, rpc);
  assert.equal(retry.state, "claimed");
});

test("stage3: pre-migration claim fails closed, never in-memory", async () => {
  // Missing RPC (0031 not applied): unavailable, nothing executes.
  const missingRpc: IdempotencyRpc = async () => ({
    data: null,
    error: { code: "PGRST202", message: "function not found" },
  });
  const claim = await claimDurableIdempotency(
    {} as never, "eddy-approval",
    approvalClaimKey("b".repeat(64)), PAYLOAD, missingRpc);
  assert.equal(claim.state, "unavailable");
  // Unknown scope / upgrade stub also refuse pre-execution.
  const unknownScopeRpc: IdempotencyRpc = async () => ({
    data: null,
    error: { code: "55000", message: "Idempotency upgrade required" },
  });
  const refused = await claimDurableIdempotency(
    {} as never, "eddy-approval",
    approvalClaimKey("c".repeat(64)), PAYLOAD, unknownScopeRpc);
  assert.equal(refused.state, "unavailable");
  const route = readFileSync(
    new URL("../app/api/agent/approval/route.ts", import.meta.url), "utf8");
  assert.match(route, /approval_claim_unavailable/);
  assert.match(route, /"eddy-approval"/);
  assert.match(route, /payload_conflict/);
  assert.match(route, /isAllowedApiOrigin\(request\)/);
  assert.match(route, /requestBearerNeedsMfa\(request, data\.user\)/);
  assert.match(route, /API_BODY_CAPS\.agentApproval/);
});

test("stage3: audit entries carry kind/counts/provenance only, never content", async () => {
  const outcome = await proposeAfterMaterials();
  const details = outcome.audit.map((entry) => entry.detail).join("\n");
  for (const secret of [
    "secret topic", "secret council topic", "my private correction",
    "Secret Slides", "DBMS",
  ]) {
    assert.ok(!details.includes(secret), `audit leaked: ${secret}`);
  }
  const proposed = outcome.audit.filter((entry) => entry.action === "proposed");
  assert.deepEqual(proposed.map((entry) => entry.detail), [
    "create-tasks provenance=after-materials tasks=1",
    "council-explain provenance=after-materials",
    "memory provenance=after-materials memory=correction",
  ]);
  for (const proposal of outcome.proposals) {
    assert.equal(proposalAuditDetail(proposal),
      proposed[outcome.proposals.indexOf(proposal)].detail);
  }
  // Panel never stores the label in audit entries.
  const panel = readFileSync(
    new URL("../components/agent-panel.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(panel, /detail: proposal\.label/);
  assert.match(panel, /proposalAuditDetail\(proposal\)/);
  // Claim happens before the local write in source order.
  const approveBody = panel.slice(panel.indexOf("async function approve"));
  assert.ok(
    approveBody.indexOf("claimLocalApproval(proposal)") <
      approveBody.indexOf("writeWorkspace(next)"),
    "server claim must precede local execution");
  assert.match(panel, /settleLocalApproval\(proposal, claim\.claimToken, "completed"\)/);
  assert.match(panel, /settleLocalApproval\(proposal, claim\.claimToken, "failed"\)/);
});

test("stage3: old stored audit labels and gap goal text are minimised on read", () => {
  const workspace = parseWorkspaceData({
    chats: [], groups: [], tasks: [], courses: [], resources: [],
    decks: [], quizzes: [], results: [], textbooks: [],
    agentAudit: [
      { id: "a1", at: now.toISOString(), action: "proposed",
        detail: "council_explain: AI Council explain “secret council topic”",
        costAssistant: 3, costDocument: 0, approval: "pending",
        approvalHash: "a".repeat(64) },
      { id: "a2", at: now.toISOString(), action: "approved",
        detail: "Remember: my private correction",
        costAssistant: 0, costDocument: 0, approval: "approved",
        approvalHash: "b".repeat(64) },
      { id: "a3", at: now.toISOString(), action: "proposed",
        detail: "memory provenance=goal memory=correction",
        costAssistant: 0, costDocument: 0, approval: "pending",
        approvalHash: "c".repeat(64) },
      { id: "a4", at: now.toISOString(), action: "tool-invalid",
        detail: "steal the secret topic", costAssistant: 0,
        costDocument: 0, approval: "not-needed" },
    ],
  });
  const details = (workspace.agentAudit ?? []).map((entry) => entry.detail);
  assert.deepEqual(details, [
    "proposal detail minimised",
    "proposal detail minimised",
    "memory provenance=goal memory=correction",
    "unknown-tool",
  ]);
  assert.equal(minimiseAuditDetail("completed", "steps 3"), "steps 3");
  assert.equal(minimiseAuditDetail("completed", "steps 3 secret"), "detail minimised");

  const memory = parseAgentMemory({
    ...consentMemory,
    gaps: [{ id: "g1", topic: "my exact goal text", at: now.toISOString() }],
  });
  assert.equal(memory?.gaps[0].topic, AGENT_GAP_TOPIC);
  const recorded = recordGap(consentMemory, { id: "g2", topic: "goal text" }, now);
  assert.equal(recorded.gaps[0].topic, AGENT_GAP_TOPIC);
  assert.ok(!JSON.stringify(recorded.gaps).includes("goal text"));
});

test("stage3: don't-know gap carries no goal text", async () => {
  const outcome = await runAgentHarness({
    model: scripted([{ text: "I don't know the answer to that from your materials, sorry." }]),
    snapshot, goal: "What is my secret exam question?",
    budgetAssistantCredits: 10, now,
  });
  assert.equal(outcome.gapTopic, AGENT_GAP_TOPIC);
  assert.ok(!JSON.stringify(outcome.audit).includes("secret exam"));
});

test("stage3: migration 0030 adds only the eddy-approval scope", () => {
  const sql = readFileSync(
    new URL("../../supabase/migrations/0030_eddy_approval_scope.sql", import.meta.url),
    "utf8");
  const base = readFileSync(
    new URL("../../supabase/migrations/0029_durable_idempotency.sql", import.meta.url),
    "utf8");
  // Scope appears in constraint + both RPC allowlists.
  assert.ok((sql.match(/'eddy-approval'/g) ?? []).length >= 3);
  assert.match(sql, /add constraint api_idempotency_keys_scope_check/);
  assert.match(sql, /drop constraint %I/);
  // No new table/columns/grants beyond 0029's functions.
  assert.doesNotMatch(sql, /create table|add column/);
  assert.equal((sql.match(/security definer/g) ?? []).length, 2);
  assert.equal((sql.match(/public\.mfa_satisfied\(\)/g) ?? []).length >= 2, true);
  // Function bodies identical to 0029 except the scope lines.
  const functionsOf = (text: string) =>
    text.slice(text.indexOf("create or replace function public.claim_api_idempotency"))
      .replace(/, 'eddy-approval'/g, "");
  assert.equal(functionsOf(sql), functionsOf(base));
  // Smoke + replay wiring.
  const smoke = readFileSync(
    new URL("../../supabase/tests/eddy_approval_smoke.sql", import.meta.url), "utf8");
  assert.match(smoke, /claim_api_idempotency\('eddy-approval'/);
  assert.match(smoke, /duplicate_in_flight/);
  assert.match(smoke, /duplicate_completed/);
  const replay = readFileSync(
    new URL("../../scripts/db-replay.sh", import.meta.url), "utf8");
  assert.match(replay, /eddy_approval_smoke\.sql/);
});

test("stage3: privacy/help/panel copy matches minimised audit + server claim", () => {
  const privacy = readFileSync(
    new URL("../app/privacy/page.tsx", import.meta.url), "utf8");
  assert.match(privacy, /confirmed as unused on Colosseum/);
  assert.match(privacy, /no proposal labels, topics, corrections, goal text/);
  const help = readFileSync(
    new URL("../app/help/page.tsx", import.meta.url), "utf8");
  assert.match(help, /another\s+tab or device cannot replay it/);
  assert.match(help, /no topics,\s+labels or document content/);
  const panel = readFileSync(
    new URL("../components/agent-panel.tsx", import.meta.url), "utf8");
  assert.match(panel, /no topics, labels or document content/);
  assert.match(panel, /your question text is not stored/);
  assert.doesNotMatch(panel, /gaps\.map\(\(g\) => g\.topic\)/);
});
