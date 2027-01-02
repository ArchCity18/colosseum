/**
 * Mandatory, payload-bound, durable API idempotency (migration 0031,
 * red-team Stage C; originally 0029).
 *
 * Every spend route requires an Idempotency-Key, claims it in
 * Postgres before charging, and binds the claim to a SHA-256 hash of
 * the canonical request payload (scope + cost-relevant fields; the
 * raw payload, document content and secrets never reach the
 * database). Same key + different payload is a 409 conflict before
 * any charge. Same key + same payload while in flight, or within
 * 24 hours of a terminal charged/delivered outcome, is refused
 * duplicate (409, original status/code only — response bodies are
 * never stored, they may contain document markdown).
 *
 * Settling distinguishes money outcomes, because releasing a key
 * after a charge stands would let a retry charge twice:
 *   delivered              work delivered, full/partial price stands
 *   partial_charge_stands  part delivered (e.g. photo markdown),
 *                          refunded down to a gate that stands
 *   failed_charge_stands   nothing delivered but a gate/partial
 *                          charge (or an unconfirmed refund) stands
 *   released               nothing charged net (pre-charge failure
 *                          or confirmed full refund): the key is
 *                          freed so an honest retry may run
 * Only `released` frees the key. Every terminal route path settles.
 *
 * Fail closed, no downgrade: a missing key is 400, a malformed key
 * is 400, and if the claim RPC is missing (0031 not applied) or
 * errors, the request is refused 503 before charging. There is no
 * in-memory fallback any more — apply 0031 before merging this
 * client (see docs/redteam-stage-c-idempotency-money.md).
 *
 * Eddy approvals send a deterministic key derived from the approval
 * hash, so a double-tapped approval replays into the same row.
 * Local Eddy approvals claim scope 'eddy-approval' before executing
 * in the browser and settle afterwards from a second request, so
 * the claim token is exposed to that route's caller. The token only
 * fences the owner's own row; the RPC scopes to auth.uid().
 */
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

export const IDEMPOTENCY_SCOPES = [
  "agent",
  "assistant",
  "assistant-photo",
  "study-set",
  "textbook",
  "academic-extract",
  "eddy-approval",
] as const;
export type IdempotencyScope = (typeof IDEMPOTENCY_SCOPES)[number];

export type IdempotencyOutcome =
  | "delivered"
  | "partial_charge_stands"
  | "failed_charge_stands"
  | "released";

export type IdempotencySettleOptions = {
  /** HTTP status of the response actually returned. */
  status?: number;
  /** Machine code of that response (^[a-z0-9_]{1,64}$). */
  code?: string;
  /** Net credits still charged after any refund (>= 0). */
  netCreditsCharged?: number;
};

export type DurableIdempotencyClaim =
  | {
      state: "claimed";
      durable: true;
      /** Fencing token for settling from a later request (Eddy
       *  approval claim). */
      claimToken: string;
      bindReservation: (reservationId: string | null | undefined) => void;
      settle: (
        outcome: IdempotencyOutcome,
        options?: IdempotencySettleOptions,
      ) => Promise<void>;
    }
  | { state: "duplicate_in_flight" }
  | {
      state: "duplicate_completed";
      originalStatus: number | null;
      originalCode: string | null;
    }
  | { state: "payload_conflict" }
  | { state: "missing_key" }
  | { state: "invalid_key" }
  | { state: "rate_limited" }
  | { state: "forbidden" }
  | { state: "unavailable" };

const KEY_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;
const CODE_PATTERN = /^[a-z0-9_]{1,64}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function hashIdempotencyKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/**
 * Canonical JSON: object keys sorted, undefined dropped, arrays in
 * order. Two payloads that differ only in key order hash the same;
 * any cost-relevant difference hashes differently. Callers pass
 * validated fields only (never headers, timestamps or request ids)
 * and may pass pre-hashed content (e.g. markdown/photo hashes) —
 * either way only the final SHA-256 leaves the server.
 */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
    .join(",")}}`;
}

export function hashIdempotencyPayload(
  scope: IdempotencyScope,
  payload: unknown,
): string {
  return createHash("sha256")
    .update(`colosseum-idempotency-v1\n${scope}\n${canonical(payload)}`, "utf8")
    .digest("hex");
}

/** SHA-256 hex of raw content (photo/file/markdown) for payloads. */
export function hashIdempotencyContent(
  content: string | Uint8Array,
): string {
  return createHash("sha256").update(content).digest("hex");
}

type RpcResult = {
  data: unknown;
  error: { code?: string; message?: string } | null;
};
export type IdempotencyRpc = (
  name: string,
  args: Record<string, unknown>,
) => PromiseLike<RpcResult>;

function asRecord(value: unknown): Record<string, unknown> | null {
  const row = Array.isArray(value) ? value[0] : value;
  return row && typeof row === "object"
    ? (row as Record<string, unknown>)
    : null;
}

/**
 * Early mandatory-key check for spend routes: run before body
 * parsing, extraction or any other work so a missing/malformed key
 * is an honest 400 with nothing charged and nothing burned.
 * Returns the refusal to send, or null when the key is usable.
 */
export function idempotencyKeyRefusal(
  key: string | null | undefined,
): { status: number; body: Record<string, unknown> } | null {
  if (!key) {
    return {
      status: 400,
      body: {
        error:
          "That request was missing its safety key, so it was not run and no credits were charged. Refresh and try again.",
        code: "missing_idempotency_key",
      },
    };
  }
  if (!KEY_PATTERN.test(key)) {
    return {
      status: 400,
      body: {
        error: "That request key was not valid. Please try again.",
        code: "invalid_idempotency_key",
      },
    };
  }
  return null;
}

/**
 * Claim `key` for `scope`, bound to `payloadHash`, on behalf of the
 * signed-in user behind `supabase`. The RPC scopes itself to
 * auth.uid() and takes no user id. Any RPC failure — including the
 * function not existing yet — is `unavailable` (503, pre-charge):
 * when we cannot prove a request is not a duplicate, we do not
 * take credits for it.
 */
export async function claimDurableIdempotency(
  supabase: SupabaseClient,
  scope: IdempotencyScope,
  key: string | null | undefined,
  payloadHash: string,
  rpcOverride?: IdempotencyRpc,
): Promise<DurableIdempotencyClaim> {
  if (!key) return { state: "missing_key" };
  if (!KEY_PATTERN.test(key)) return { state: "invalid_key" };
  if (!HASH_PATTERN.test(payloadHash)) return { state: "unavailable" };

  const rpc: IdempotencyRpc =
    rpcOverride ??
    ((name, args) =>
      supabase.rpc(name, args) as PromiseLike<RpcResult>);
  const keyHash = hashIdempotencyKey(key);

  const { data, error } = await rpc("claim_api_idempotency", {
    p_scope: scope,
    p_key_hash: keyHash,
    p_payload_hash: payloadHash,
  });
  if (error) {
    if (error.code === "42501") return { state: "forbidden" };
    console.error("Idempotency claim failed", { scope, code: error.code });
    return { state: "unavailable" };
  }

  const row = asRecord(data);
  if (!row || typeof row.state !== "string") {
    console.error("Idempotency claim failed", { scope, code: "bad-shape" });
    return { state: "unavailable" };
  }
  if (row.state === "duplicate_in_flight") {
    return { state: "duplicate_in_flight" };
  }
  if (row.state === "payload_conflict") {
    return { state: "payload_conflict" };
  }
  if (row.state === "duplicate_completed") {
    const status = Number(row.response_status);
    return {
      state: "duplicate_completed",
      originalStatus:
        Number.isInteger(status) && status >= 100 && status <= 599
          ? status
          : null,
      originalCode:
        typeof row.response_code === "string" &&
        CODE_PATTERN.test(row.response_code)
          ? row.response_code
          : null,
    };
  }
  if (row.state === "rate_limited") return { state: "rate_limited" };
  if (
    row.state !== "claimed" ||
    typeof row.claim_token !== "string" ||
    !TOKEN_PATTERN.test(row.claim_token)
  ) {
    console.error("Idempotency claim failed", { scope, code: "bad-shape" });
    return { state: "unavailable" };
  }

  const claimToken = row.claim_token;
  let reservationId: string | null = null;
  let settled = false;
  return {
    state: "claimed",
    durable: true,
    claimToken,
    bindReservation: (id) => {
      if (typeof id === "string" && TOKEN_PATTERN.test(id)) {
        reservationId = id;
      }
    },
    settle: async (outcome, options) => {
      if (settled) return;
      settled = true;
      await settleDurableIdempotency(
        supabase, scope, key, claimToken, outcome,
        { ...options, reservationId }, rpc);
    },
  };
}

export type DurableIdempotencySettleResult =
  | { ok: true }
  | { ok: false; reason: "invalid" | "unavailable" | "refused" };

/**
 * Settle a previously claimed key by fencing token. One retry: a
 * lost settle leaves the key claimed until its lease expires,
 * refusing honest retries as in-flight (never a double charge).
 * The settle RPC itself is idempotent for same token+outcome.
 * `refused` = stale token / outcome flip (nothing settled);
 * `unavailable` = RPC error or pre-migration (nothing settled,
 * but the claim lease still blocks replay until it expires).
 */
export async function settleDurableIdempotency(
  supabase: SupabaseClient,
  scope: IdempotencyScope,
  key: string,
  claimToken: string,
  outcome: IdempotencyOutcome,
  options?: IdempotencySettleOptions & { reservationId?: string | null },
  rpcOverride?: IdempotencyRpc,
): Promise<DurableIdempotencySettleResult> {
  if (!KEY_PATTERN.test(key) || !TOKEN_PATTERN.test(claimToken)) {
    return { ok: false, reason: "invalid" };
  }
  const rpc: IdempotencyRpc =
    rpcOverride ??
    ((name, args) =>
      supabase.rpc(name, args) as PromiseLike<RpcResult>);
  const keyHash = hashIdempotencyKey(key);
  const status = options?.status ?? (outcome === "delivered" ? 200 : 500);
  const code =
    options?.code && CODE_PATTERN.test(options.code)
      ? options.code
      : outcome === "delivered"
        ? "ok"
        : outcome;
  const reservationId =
    options?.reservationId && TOKEN_PATTERN.test(options.reservationId)
      ? options.reservationId
      : null;
  const netCreditsCharged =
    Number.isInteger(options?.netCreditsCharged) &&
    (options?.netCreditsCharged ?? -1) >= 0 &&
    (options?.netCreditsCharged ?? 99) <= 40
      ? options?.netCreditsCharged
      : null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await rpc("settle_api_idempotency", {
      p_scope: scope,
      p_key_hash: keyHash,
      p_claim_token: claimToken,
      p_outcome: outcome,
      p_response_status:
        Number.isInteger(status) && status >= 100 && status <= 599
          ? status
          : null,
      p_response_code: code,
      p_reservation_id: reservationId,
      p_net_credits_charged: netCreditsCharged,
    });
    if (!result.error) {
      const row = asRecord(result.data);
      return row?.ok === true
        ? { ok: true }
        : { ok: false, reason: "refused" };
    }
    if (attempt === 1) {
      console.error("Idempotency settle failed", {
        scope,
        code: result.error.code,
      });
      return { ok: false, reason: "unavailable" };
    }
  }
  return { ok: false, reason: "unavailable" };
}

/** Response body for a refused claim; null when the route may run. */
export function idempotencyRefusal(
  claim: DurableIdempotencyClaim,
): { status: number; body: Record<string, unknown> } | null {
  switch (claim.state) {
    case "claimed":
      return null;
    case "missing_key":
      return idempotencyKeyRefusal(null);
    case "invalid_key":
      return idempotencyKeyRefusal("!");
    case "duplicate_in_flight":
      return {
        status: 409,
        body: {
          error:
            "That exact request is already running. Wait for it to finish instead of sending it again — you have not been charged twice.",
          code: "duplicate_request",
        },
      };
    case "duplicate_completed":
      return {
        status: 409,
        body: {
          error:
            "That exact request already finished. Send a new request if you want another result — you have not been charged twice.",
          code: "duplicate_request",
          ...(claim.originalStatus !== null
            ? { originalStatus: claim.originalStatus }
            : {}),
          ...(claim.originalCode !== null
            ? { originalCode: claim.originalCode }
            : {}),
        },
      };
    case "payload_conflict":
      return {
        status: 409,
        body: {
          error:
            "That request key was already used for a different request, so this one was not run and no credits were charged. Send it again as a new request.",
          code: "idempotency_payload_conflict",
        },
      };
    case "rate_limited":
      return {
        status: 429,
        body: {
          error:
            "Too many requests are being tracked for your account right now. Wait a little, then try again — no credits were charged.",
          code: "idempotency_rate_limited",
        },
      };
    case "forbidden":
      return {
        status: 403,
        body: {
          error: "Please complete MFA verification, then try again.",
          code: "mfa_required",
        },
      };
    case "unavailable":
      return {
        status: 503,
        body: {
          error:
            "That request could not be checked safely, so it was not run and no credits were charged. Please try again shortly.",
          code: "idempotency_unavailable",
        },
      };
  }
}
