import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  claimDurableIdempotency,
  hashIdempotencyContent,
  hashIdempotencyKey,
  hashIdempotencyPayload,
  idempotencyKeyRefusal,
  idempotencyRefusal,
  type IdempotencyRpc,
} from "./durable-idempotency";
import {
  LogicalOperationKeys,
  operationSignature,
} from "./idempotency-client";

/**
 * Red-team Stage C: mandatory payload-bound idempotency.
 * Adversarial matrix: missing/malformed key, payload swap, retry
 * reuse, concurrent duplicate, partial-charge settle, refund
 * settle, lost response, missing-RPC fallback, RPC rate limit.
 * The fake RPC models the 0031 SQL semantics; the SQL smoke
 * (supabase/tests/idempotency_smoke.sql) proves the real RPCs.
 */

const dummyClient = {} as never;
const TOKEN = "11111111-2222-3333-4444-555555555555";
const RESERVATION = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const PAYLOAD = hashIdempotencyPayload("study-set", { storagePath: "u/a.pdf" });

function rpcReturning(
  handler: (name: string, args: Record<string, unknown>) => unknown,
  calls: Array<{ name: string; args: Record<string, unknown> }> = [],
): IdempotencyRpc {
  return async (name, args) => {
    calls.push({ name, args });
    const result = handler(name, args) as {
      data?: unknown;
      error?: { code?: string; message?: string } | null;
    };
    return { data: result.data ?? null, error: result.error ?? null };
  };
}

/** Fake 0031 Postgres: one row per (scope, key_hash), payload-bound. */
function fakeServer() {
  const rows = new Map<string, {
    state: string; token: string; payload: unknown;
    outcome: string | null; status: unknown; code: unknown;
  }>();
  let seq = 0;
  const rpc: IdempotencyRpc = async (name, args) => {
    const id = `${args.p_scope}:${args.p_key_hash}`;
    if (name === "claim_api_idempotency") {
      const row = rows.get(id);
      if (row && (row.state === "claimed" || row.state === "completed")) {
        if (row.payload !== args.p_payload_hash) {
          return { data: { state: "payload_conflict" }, error: null };
        }
        if (row.state === "claimed") {
          return { data: { state: "duplicate_in_flight" }, error: null };
        }
        return {
          data: {
            state: "duplicate_completed",
            response_status: row.status, response_code: row.code,
          },
          error: null,
        };
      }
      seq += 1;
      const token = `11111111-2222-3333-4444-${String(seq).padStart(12, "0")}`;
      rows.set(id, {
        state: "claimed", token, payload: args.p_payload_hash,
        outcome: null, status: null, code: null,
      });
      return { data: { state: "claimed", claim_token: token }, error: null };
    }
    const row = rows.get(id);
    if (!row || row.token !== args.p_claim_token) {
      return { data: { ok: false, reason: "stale_token" }, error: null };
    }
    if (row.state !== "claimed") {
      return row.outcome === args.p_outcome
        ? { data: { ok: true, already_settled: true }, error: null }
        : { data: { ok: false, reason: "already_settled" }, error: null };
    }
    row.outcome = String(args.p_outcome);
    row.state = args.p_outcome === "released" ? "failed" : "completed";
    row.status = args.p_response_status;
    row.code = args.p_response_code;
    return { data: { ok: true }, error: null };
  };
  return { rpc, rows };
}

test("claim hashes key+payload, binds reservation, settles once with outcome", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const rpc = rpcReturning(
    (name) =>
      name === "claim_api_idempotency"
        ? { data: { state: "claimed", claim_token: TOKEN } }
        : { data: { ok: true } },
    calls,
  );
  const claim = await claimDurableIdempotency(
    dummyClient, "study-set", "key-12345678", PAYLOAD, rpc);
  assert.equal(claim.state, "claimed");
  if (claim.state !== "claimed") return;
  assert.equal(calls[0].args.p_key_hash, hashIdempotencyKey("key-12345678"));
  assert.equal(calls[0].args.p_payload_hash, PAYLOAD);
  assert.ok(!JSON.stringify(calls).includes("key-12345678"));
  assert.ok(!JSON.stringify(calls).includes("u/a.pdf"));
  claim.bindReservation(RESERVATION);
  claim.bindReservation("not-a-uuid");
  await claim.settle("delivered", { status: 200, code: "ok", netCreditsCharged: 1 });
  await claim.settle("released");
  const settles = calls.filter((c) => c.name === "settle_api_idempotency");
  assert.equal(settles.length, 1, "second settle is a no-op");
  assert.equal(settles[0].args.p_outcome, "delivered");
  assert.equal(settles[0].args.p_reservation_id, RESERVATION);
  assert.equal(settles[0].args.p_net_credits_charged, 1);
});

test("payload hash: canonical key order, scope-bound, content-sensitive", () => {
  const a = hashIdempotencyPayload("assistant", { b: 1, a: { d: 2, c: 3 } });
  const b = hashIdempotencyPayload("assistant", { a: { c: 3, d: 2 }, b: 1 });
  assert.equal(a, b);
  assert.notEqual(a, hashIdempotencyPayload("agent", { b: 1, a: { d: 2, c: 3 } }));
  assert.notEqual(a, hashIdempotencyPayload("assistant", { b: 2, a: { d: 2, c: 3 } }));
  assert.equal(
    hashIdempotencyPayload("assistant", { x: undefined, y: 1 }),
    hashIdempotencyPayload("assistant", { y: 1 }));
  assert.notEqual(hashIdempotencyContent("doc one"), hashIdempotencyContent("doc two"));
  assert.match(PAYLOAD, /^[0-9a-f]{64}$/);
});

test("missing key is 400 and malformed key is 400, before any RPC", async () => {
  let rpcCalls = 0;
  const rpc = rpcReturning(() => {
    rpcCalls += 1;
    return { data: { state: "claimed", claim_token: TOKEN } };
  });
  for (const missing of [null, undefined, ""]) {
    const claim = await claimDurableIdempotency(
      dummyClient, "agent", missing, PAYLOAD, rpc);
    assert.equal(claim.state, "missing_key");
    const refusal = idempotencyRefusal(claim);
    assert.equal(refusal?.status, 400);
    assert.equal(refusal?.body.code, "missing_idempotency_key");
    assert.equal(idempotencyKeyRefusal(missing)?.status, 400);
  }
  for (const bad of ["x", "has spaces in it", "a".repeat(129), "key/with/slash"]) {
    const claim = await claimDurableIdempotency(
      dummyClient, "agent", bad, PAYLOAD, rpc);
    assert.equal(claim.state, "invalid_key", bad);
    assert.equal(idempotencyRefusal(claim)?.status, 400);
    assert.equal(idempotencyKeyRefusal(bad)?.body.code, "invalid_idempotency_key");
  }
  assert.equal(idempotencyKeyRefusal("valid-key-1234"), null);
  assert.equal(rpcCalls, 0, "no RPC for missing/malformed keys");
});

test("payload swap under same key conflicts 409, in-flight and after completion", async () => {
  const { rpc } = fakeServer();
  const other = hashIdempotencyPayload("study-set", { storagePath: "u/b.pdf" });
  const first = await claimDurableIdempotency(
    dummyClient, "study-set", "key-swap-1234", PAYLOAD, rpc);
  assert.equal(first.state, "claimed");
  const swapInFlight = await claimDurableIdempotency(
    dummyClient, "study-set", "key-swap-1234", other, rpc);
  assert.equal(swapInFlight.state, "payload_conflict");
  assert.equal(idempotencyRefusal(swapInFlight)?.status, 409);
  assert.equal(
    idempotencyRefusal(swapInFlight)?.body.code, "idempotency_payload_conflict");
  if (first.state === "claimed") {
    await first.settle("delivered", { status: 200, code: "ok", netCreditsCharged: 1 });
  }
  const swapAfter = await claimDurableIdempotency(
    dummyClient, "study-set", "key-swap-1234", other, rpc);
  assert.equal(swapAfter.state, "payload_conflict");
  // Same key + same payload replays as duplicate, status/code only.
  const replay = await claimDurableIdempotency(
    dummyClient, "study-set", "key-swap-1234", PAYLOAD, rpc);
  assert.equal(replay.state, "duplicate_completed");
  assert.equal(idempotencyRefusal(replay)?.body.originalStatus, 200);
});

test("concurrent duplicate and lost response: one claim, retry refused", async () => {
  const { rpc } = fakeServer();
  const [a, b] = await Promise.all([
    claimDurableIdempotency(dummyClient, "assistant", "key-conc-1234", PAYLOAD, rpc),
    claimDurableIdempotency(dummyClient, "assistant", "key-conc-1234", PAYLOAD, rpc),
  ]);
  assert.deepEqual([a.state, b.state].sort(), ["claimed", "duplicate_in_flight"]);
  const winner = a.state === "claimed" ? a : b;
  if (winner.state === "claimed") {
    // Response lost after delivery+settle: same-key retry must not re-run.
    await winner.settle("delivered", { status: 200, code: "ok", netCreditsCharged: 1 });
  }
  const retry = await claimDurableIdempotency(
    dummyClient, "assistant", "key-conc-1234", PAYLOAD, rpc);
  assert.equal(retry.state, "duplicate_completed");
});

test("partial/gate charge settle stays terminal; refunded settle releases", async () => {
  const { rpc } = fakeServer();
  for (const outcome of ["partial_charge_stands", "failed_charge_stands"] as const) {
    const key = `key-${outcome}-1`;
    const claim = await claimDurableIdempotency(
      dummyClient, "textbook", key, PAYLOAD, rpc);
    assert.equal(claim.state, "claimed");
    if (claim.state === "claimed") {
      await claim.settle(outcome, { status: 502, code: "generation_failed", netCreditsCharged: 1 });
    }
    const retry = await claimDurableIdempotency(
      dummyClient, "textbook", key, PAYLOAD, rpc);
    assert.equal(retry.state, "duplicate_completed", outcome);
  }
  const refunded = await claimDurableIdempotency(
    dummyClient, "textbook", "key-refunded-1", PAYLOAD, rpc);
  assert.equal(refunded.state, "claimed");
  if (refunded.state === "claimed") {
    await refunded.settle("released", { status: 502, code: "aborted", netCreditsCharged: 0 });
  }
  const honestRetry = await claimDurableIdempotency(
    dummyClient, "textbook", "key-refunded-1", PAYLOAD, rpc);
  assert.equal(honestRetry.state, "claimed", "confirmed refund frees the key");
});

test("missing RPC fails closed 503 — no in-memory downgrade", async () => {
  for (const error of [
    { code: "PGRST202", message: "function not found" },
    { code: "42883", message: "undefined function" },
    { code: "55000", message: "Idempotency upgrade required" },
    { code: "XX000", message: "boom" },
  ]) {
    const claim = await claimDurableIdempotency(
      dummyClient, "assistant", "key-norpc-1234", PAYLOAD,
      rpcReturning(() => ({ error })));
    assert.equal(claim.state, "unavailable", error.code);
    assert.equal(idempotencyRefusal(claim)?.status, 503);
  }
});

test("rate-limited, forbidden and bad shapes refuse pre-charge", async () => {
  const cases: Array<[unknown, string, number]> = [
    [{ data: { state: "rate_limited" } }, "rate_limited", 429],
    [{ error: { code: "42501", message: "MFA" } }, "forbidden", 403],
    [{ data: { state: "claimed", claim_token: "nope" } }, "unavailable", 503],
    [{ data: { state: "surprise" } }, "unavailable", 503],
    [{ data: null }, "unavailable", 503],
  ];
  for (const [result, state, status] of cases) {
    const claim = await claimDurableIdempotency(
      dummyClient, "assistant", `key-${state}-1234`, PAYLOAD,
      rpcReturning(() => result));
    assert.equal(claim.state, state);
    assert.equal(idempotencyRefusal(claim)?.status, status);
  }
});

test("settle retries once on transient failure", async () => {
  let settleAttempts = 0;
  const rpc = rpcReturning((name) => {
    if (name === "claim_api_idempotency") {
      return { data: { state: "claimed", claim_token: TOKEN } };
    }
    settleAttempts += 1;
    return settleAttempts === 1
      ? { error: { code: "XX000", message: "transient" } }
      : { data: { ok: true } };
  });
  const claim = await claimDurableIdempotency(
    dummyClient, "academic-extract", "key-retry-1234", PAYLOAD, rpc);
  assert.equal(claim.state, "claimed");
  if (claim.state === "claimed") {
    await claim.settle("released", { status: 502, code: "provider_error", netCreditsCharged: 0 });
  }
  assert.equal(settleAttempts, 2);
});

test("client keys: retry reuses, response retires, new operation mints", () => {
  let seq = 0;
  const keys = new LogicalOperationKeys(() => `key-${++seq}-abcdefgh`);
  const sig = operationSignature(["assistant", "same question"]);
  const first = keys.keyFor(sig);
  assert.equal(keys.keyFor(sig), first, "double-click / lost-response retry reuses");
  keys.responseReceived(sig);
  assert.notEqual(keys.keyFor(sig), first, "known outcome -> new logical operation");
  const other = operationSignature(["assistant", "different question"]);
  assert.notEqual(keys.keyFor(other), keys.keyFor(sig));
  assert.notEqual(
    operationSignature(["study-set", "a.pdf"]),
    operationSignature(["textbook", "a.pdf"]));
});

test("0031 SQL: payload binding, outcomes, rate limits, bounded GC, no downgrade", () => {
  const sql = readFileSync(
    new URL("../../supabase/migrations/0031_payload_bound_idempotency.sql", import.meta.url),
    "utf8",
  );
  assert.match(sql, /add column if not exists payload_hash/);
  assert.match(sql, /add column if not exists settle_outcome/);
  assert.match(sql, /add column if not exists net_credits_charged/);
  assert.match(sql, /'partial_charge_stands'/);
  assert.match(sql, /'failed_charge_stands'/);
  assert.match(sql, /payload_hash is distinct from p_payload_hash/);
  assert.match(sql, /'payload_conflict'/);
  // Old unbound claim refuses; old settle dropped.
  assert.match(sql, /Idempotency upgrade required/);
  assert.match(sql, /drop function if exists public\.settle_api_idempotency\(\s*text, text, uuid, text, integer, text, uuid\)/);
  // Rate buckets: RPC-only table + internal function, all five buckets.
  assert.match(sql, /create table if not exists public\.api_rpc_rate_buckets/);
  assert.match(sql, /revoke all on table public\.api_rpc_rate_buckets\s+from public, anon, authenticated/);
  assert.match(sql, /revoke all on function public\.rpc_rate_limit_hit\(uuid, text, integer\)\s+from public, anon, authenticated/);
  for (const [bucket, limit] of [
    ["idempotency_claim", 90], ["idempotency_settle", 180],
    ["credit_consume", 90], ["credit_refund", 90], ["credit_peek", 600],
  ] as const) {
    assert.match(sql, new RegExp(`rpc_rate_limit_hit\\(target_user, '${bucket}', ${limit}\\)`), bucket);
  }
  assert.match(sql, /'rate_limited', true/);
  // Bounded GC, refund MFA, single-credit wrapper revoked.
  assert.match(sql, /pg_try_advisory_xact_lock/);
  assert.match(sql, /limit 50/);
  assert.match(sql, /limit 100/);
  assert.doesNotMatch(sql, /limit 200/);
  const refund = sql.slice(sql.indexOf("function public.refund_ai_request_units"));
  assert.match(refund.slice(0, 900), /mfa_satisfied\(\)/);
  assert.match(sql, /revoke all on function public\.consume_ai_request\(text\)\s+from public, anon, authenticated/);
  assert.doesNotMatch(sql, /grant execute[^;]*to anon/);
  assert.doesNotMatch(sql, /response_body|payload jsonb|payload text/);
});

test("every spend route: mandatory key, payload claim before charge, outcome settle", () => {
  const routes: Record<string, string> = {
    agent: "src/app/api/agent/route.ts",
    assistant: "src/app/api/assistant/route.ts",
    "assistant-photo": "src/app/api/assistant/photo/route.ts",
    "study-set": "src/app/api/study-set/route.ts",
    textbook: "src/app/api/textbook/route.ts",
    "academic-extract": "src/app/api/academic-extract/route.ts",
  };
  for (const [scope, path] of Object.entries(routes)) {
    const source = readFileSync(path, "utf8");
    // Mandatory key checked before body parsing/work.
    assert.ok(
      source.indexOf("idempotencyKeyRefusal(") <
        Math.min(
          ...["readJsonBody(", "readFormDataBody("]
            .map((n) => source.indexOf(n)).filter((i) => i >= 0)),
      `${path}: key check must precede body read`);
    assert.match(source, new RegExp(`hashIdempotencyPayload\\("${scope}"`), path);
    assert.ok(
      source.indexOf("claimDurableIdempotency(") <
        source.indexOf("consumeAiRequestUnits("),
      `${path}: claim must come before charging`);
    assert.doesNotMatch(source, /generationIdempotencyGuard|no_key/, path);
    assert.doesNotMatch(source, /settleClaim\((true|false)\)/, path);
    assert.match(source, /settleClaim\("released"/, path);
    assert.match(source, /settleClaim\("delivered"|settleClaim\(\s*\n?\s*outcome|settleClaim\(\s*\n?\s*decision|settleClaim\(\s*\n?\s*refunded|settleClaim\(\s*\n?\s*creditsCharged/, path);
    assert.doesNotMatch(source, /(?<!await )(?<!const )settleClaim\(/, path);
  }
  // Charged-standing failures settle terminal, never released.
  const studySet = readFileSync(routes["study-set"], "utf8");
  assert.ok((studySet.match(/failed_charge_stands/g) ?? []).length >= 4);
  assert.ok((studySet.match(/"delivered"/g) ?? []).length >= 2,
    "markdown AND pdf success paths settle delivered");
  const assistant = readFileSync(routes.assistant, "utf8");
  assert.match(assistant, /all-members-failed[\s\S]{0,400}failed_charge_stands/);
  // No migration fallback anywhere in the money path.
  for (const path of [
    "src/lib/durable-idempotency.ts", "src/lib/ai-rate-limit.ts",
    "src/lib/api-reliability.ts",
  ]) {
    const source = readFileSync(path, "utf8");
    assert.doesNotMatch(source, /isMissingFunction|IdempotencyGuard|staged: true/, path);
  }
  // First-party clients never mint a fresh key per fetch attempt.
  for (const path of [
    "src/components/study-assistant.tsx", "src/components/agent-panel.tsx",
    "src/components/pdf-study-set.tsx", "src/components/academic-intelligence.tsx",
  ]) {
    const source = readFileSync(path, "utf8");
    assert.doesNotMatch(source, /"Idempotency-Key": crypto\.randomUUID\(\)/, path);
    assert.match(source, /LogicalOperationKeys|approvalIdempotencyKey/, path);
  }
  const panel = readFileSync("src/components/agent-panel.tsx", "utf8");
  assert.match(panel, /approvalIdempotencyKey\(proposal\.approvalHash\)/);
});
