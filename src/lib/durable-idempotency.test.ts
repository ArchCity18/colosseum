import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  claimDurableIdempotency,
  hashIdempotencyKey,
  idempotencyRefusal,
  type IdempotencyRpc,
} from "./durable-idempotency";

const dummyClient = {} as never;
const TOKEN = "11111111-2222-3333-4444-555555555555";
const RESERVATION = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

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

test("durable claim hashes the key, binds reservation, settles once", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const rpc = rpcReturning(
    (name) =>
      name === "claim_api_idempotency"
        ? { data: { state: "claimed", claim_token: TOKEN } }
        : { data: { ok: true } },
    calls,
  );
  const claim = await claimDurableIdempotency(
    dummyClient, "study-set", "user-a", "key-12345678", rpc);
  assert.equal(claim.state, "claimed");
  if (claim.state !== "claimed") return;
  assert.equal(claim.durable, true);
  // Raw key never leaves the server; only its SHA-256 hex.
  assert.equal(calls[0].args.p_key_hash, hashIdempotencyKey("key-12345678"));
  assert.match(String(calls[0].args.p_key_hash), /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(calls).includes("key-12345678"));
  claim.bindReservation(RESERVATION);
  claim.bindReservation("not-a-uuid");
  await claim.settle(true, { status: 200, code: "ok" });
  await claim.settle(false);
  const settles = calls.filter((c) => c.name === "settle_api_idempotency");
  assert.equal(settles.length, 1, "second settle is a no-op");
  assert.equal(settles[0].args.p_claim_token, TOKEN);
  assert.equal(settles[0].args.p_outcome, "completed");
  assert.equal(settles[0].args.p_reservation_id, RESERVATION);
  assert.equal(settles[0].args.p_response_status, 200);
});

test("duplicate completed replays status/code only, never a body", async () => {
  const rpc = rpcReturning(() => ({
    data: {
      state: "duplicate_completed",
      response_status: 200,
      response_code: "ok",
      body: "secret document markdown",
    },
  }));
  const claim = await claimDurableIdempotency(
    dummyClient, "textbook", "user-a", "key-abcdefgh", rpc);
  assert.equal(claim.state, "duplicate_completed");
  const refusal = idempotencyRefusal(claim);
  assert.equal(refusal?.status, 409);
  assert.equal(refusal?.body.originalStatus, 200);
  assert.equal(refusal?.body.originalCode, "ok");
  assert.ok(!JSON.stringify(refusal).includes("secret"));
});

test("in-flight, rate-limited, forbidden and bad shapes refuse pre-charge", async () => {
  const cases: Array<[unknown, string, number]> = [
    [{ data: { state: "duplicate_in_flight" } }, "duplicate_in_flight", 409],
    [{ data: { state: "rate_limited" } }, "rate_limited", 429],
    [{ error: { code: "42501", message: "MFA" } }, "forbidden", 403],
    [{ error: { code: "XX000", message: "boom" } }, "unavailable", 503],
    [{ data: { state: "claimed", claim_token: "nope" } }, "unavailable", 503],
    [{ data: { state: "surprise" } }, "unavailable", 503],
    [{ data: null }, "unavailable", 503],
  ];
  for (const [result, state, status] of cases) {
    const claim = await claimDurableIdempotency(
      dummyClient, "assistant", "user-a", `key-${state}-1234`,
      rpcReturning(() => result));
    assert.equal(claim.state, state);
    assert.equal(idempotencyRefusal(claim)?.status, status);
  }
});

test("missing key runs unprotected; malformed key is refused", async () => {
  let rpcCalls = 0;
  const rpc = rpcReturning(() => {
    rpcCalls += 1;
    return { data: { state: "claimed", claim_token: TOKEN } };
  });
  const noKey = await claimDurableIdempotency(
    dummyClient, "agent", "user-a", null, rpc);
  assert.equal(noKey.state, "no_key");
  assert.equal(idempotencyRefusal(noKey), null);
  for (const bad of ["x", "has spaces in it", "a".repeat(129), "key/with/slash"]) {
    const claim = await claimDurableIdempotency(
      dummyClient, "agent", "user-a", bad, rpc);
    assert.equal(claim.state, "invalid_key", bad);
    assert.equal(idempotencyRefusal(claim)?.status, 400);
  }
  assert.equal(rpcCalls, 0, "no RPC for missing/malformed keys");
});

test("pre-0029 missing RPC falls back to in-memory guard, labelled", async () => {
  const rpc = rpcReturning(() => ({
    error: { code: "PGRST202", message: "claim_api_idempotency not found" },
  }));
  const first = await claimDurableIdempotency(
    dummyClient, "assistant-photo", "user-fallback", "key-fallback-1", rpc);
  assert.equal(first.state, "claimed");
  if (first.state !== "claimed") return;
  assert.equal(first.durable, false);
  const duplicate = await claimDurableIdempotency(
    dummyClient, "assistant-photo", "user-fallback", "key-fallback-1", rpc);
  assert.equal(duplicate.state, "duplicate_in_flight");
  await first.settle(false);
  const retry = await claimDurableIdempotency(
    dummyClient, "assistant-photo", "user-fallback", "key-fallback-1", rpc);
  assert.equal(retry.state, "claimed", "failed attempt releases the key");
  if (retry.state === "claimed") await retry.settle(true);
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
    dummyClient, "academic-extract", "user-a", "key-retry-1234", rpc);
  assert.equal(claim.state, "claimed");
  if (claim.state === "claimed") await claim.settle(false, { status: 502, code: "provider_error" });
  assert.equal(settleAttempts, 2);
});

test("0029 SQL: owner+MFA RPCs, fencing, retention, no bodies", () => {
  const sql = readFileSync(
    new URL("../../supabase/migrations/0029_durable_idempotency.sql", import.meta.url),
    "utf8",
  );
  assert.match(sql, /create table if not exists public\.api_idempotency_keys/);
  assert.match(sql, /unique \(user_id, scope, key_hash\)/);
  assert.match(sql, /key_hash ~ '\^\[0-9a-f\]\{64\}\$'/);
  assert.match(sql, /references auth\.users\(id\) on delete cascade/);
  assert.match(sql, /revoke all on table public\.api_idempotency_keys\s+from public, anon, authenticated/);
  assert.doesNotMatch(sql, /response_body|body jsonb|body text/);
  for (const fn of ["claim_api_idempotency", "settle_api_idempotency"]) {
    assert.match(sql, new RegExp(`create or replace function public\\.${fn}\\(`));
  }
  assert.equal((sql.match(/security definer/g) ?? []).length, 2);
  assert.equal((sql.match(/set search_path = ''/g) ?? []).length, 2);
  assert.equal((sql.match(/public\.mfa_satisfied\(\)/g) ?? []).length >= 3, true);
  assert.equal((sql.match(/auth\.uid\(\)/g) ?? []).length >= 2, true);
  // Lease, retention, failed release window, abuse cap, GC.
  assert.match(sql, /interval '15 minutes'/);
  assert.match(sql, /interval '24 hours'/);
  assert.match(sql, /interval '1 hour'/);
  assert.match(sql, /live_rows >= 1000/);
  assert.match(sql, /limit 200/);
  // Fencing + idempotent settle + reservation owner verification.
  assert.match(sql, /existing\.claim_token <> p_claim_token/);
  assert.match(sql, /'stale_token'/);
  assert.match(sql, /already_settled/);
  assert.match(sql, /from public\.ai_credit_reservations\s+where id = p_reservation_id and user_id = target_user/);
  // All six spend scopes, in table check and both RPCs.
  for (const scope of [
    "agent", "assistant", "assistant-photo",
    "study-set", "textbook", "academic-extract",
  ]) {
    assert.ok((sql.match(new RegExp(`'${scope}'`, "g")) ?? []).length >= 3, scope);
  }
  assert.match(sql, /grant execute on function public\.claim_api_idempotency\(text, text\)\s+to authenticated/);
  assert.doesNotMatch(sql, /grant execute[^;]*to anon/);
});

test("every spend route claims durably before charging (source pin)", () => {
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
    assert.match(source, /claimDurableIdempotency\(/, path);
    assert.match(source, new RegExp(`"${scope}"`), path);
    assert.match(source, /idempotencyRefusal\(claim\)/, path);
    assert.match(source, /claim\.bindReservation\(charge\.reservationId\)/, path);
    assert.doesNotMatch(source, /generationIdempotencyGuard/, path);
    // Claim precedes the primary charge in source order.
    assert.ok(
      source.indexOf("claimDurableIdempotency(") <
        source.indexOf("consumeAiRequestUnits("),
      `${path}: claim must come before charging`,
    );
    // Every settle is awaited so completion is durable before reply.
    assert.doesNotMatch(source, /(?<!await )(?<!const )settleClaim\(/, path);
  }
  // Eddy approvals keep their deterministic key into the agent route.
  const panel = readFileSync("src/components/agent-panel.tsx", "utf8");
  assert.match(panel, /approvalIdempotencyKey\(proposal\.approvalHash\)/);
});
