/**
 * Durable API idempotency (migration 0029): the Stage 3 in-memory
 * guard, made restart- and instance-proof.
 *
 * Every charged route claims its Idempotency-Key in Postgres before
 * charging. The raw key never reaches the database -- only its
 * SHA-256 hex. A duplicate during the 15-minute claim lease is
 * refused duplicate_in_flight; a replay within 24 hours of a
 * delivered result is refused duplicate_completed carrying the
 * original HTTP status/code (response bodies are never stored:
 * they may contain document markdown). A failed/refunded attempt
 * settles 'failed' and releases the key so an honest retry runs.
 * Settling binds the outcome to the credit reservation that paid.
 *
 * Pre-migration degradation, stated plainly: if the RPC does not
 * exist yet (0029 not applied), claim falls back to the Stage 3
 * in-memory guard -- same-instance protection only, exactly as
 * before this change. Any other RPC error is 'unavailable' and
 * the route refuses BEFORE charging: when we cannot prove a
 * request is not a duplicate, we do not take credits for it.
 *
 * Eddy approvals already send a deterministic key derived from
 * the approval hash, so a double-tapped approval replays into
 * the same durable row and cannot charge twice.
 */
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { generationIdempotencyGuard } from "./api-reliability";

export const IDEMPOTENCY_SCOPES = [
  "agent",
  "assistant",
  "assistant-photo",
  "study-set",
  "textbook",
  "academic-extract",
] as const;
export type IdempotencyScope = (typeof IDEMPOTENCY_SCOPES)[number];

export type IdempotencySettleOptions = {
  /** HTTP status of the response actually returned. */
  status?: number;
  /** Machine code of that response (^[a-z0-9_]{1,64}$). */
  code?: string;
};

export type DurableIdempotencyClaim =
  | {
      state: "claimed" | "no_key";
      /** True when the claim lives in Postgres, false on the
       *  pre-0029 in-memory fallback (or no key at all). */
      durable: boolean;
      bindReservation: (reservationId: string | null | undefined) => void;
      settle: (
        delivered: boolean,
        options?: IdempotencySettleOptions,
      ) => Promise<void>;
    }
  | { state: "duplicate_in_flight" }
  | {
      state: "duplicate_completed";
      originalStatus: number | null;
      originalCode: string | null;
    }
  | { state: "invalid_key" }
  | { state: "rate_limited" }
  | { state: "forbidden" }
  | { state: "unavailable" };

const KEY_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;
const CODE_PATTERN = /^[a-z0-9_]{1,64}$/;
const TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function hashIdempotencyKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

type RpcResult = {
  data: unknown;
  error: { code?: string; message?: string } | null;
};
export type IdempotencyRpc = (
  name: string,
  args: Record<string, unknown>,
) => PromiseLike<RpcResult>;

function isMissingFunction(error: { code?: string; message?: string }): boolean {
  return (
    error.code === "PGRST202" ||
    error.code === "42883" ||
    /claim_api_idempotency|settle_api_idempotency|schema cache/i.test(
      error.message ?? "",
    )
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  const row = Array.isArray(value) ? value[0] : value;
  return row && typeof row === "object"
    ? (row as Record<string, unknown>)
    : null;
}

const noopClaim = (
  state: "claimed" | "no_key",
  durable: boolean,
): DurableIdempotencyClaim => ({
  state,
  durable,
  bindReservation: () => {},
  settle: async () => {},
});

/**
 * Claim `key` for `scope` on behalf of the signed-in user behind
 * `supabase`. `userId` is used only for the in-memory fallback
 * key; the RPC scopes itself to auth.uid() and takes no user id.
 */
export async function claimDurableIdempotency(
  supabase: SupabaseClient,
  scope: IdempotencyScope,
  userId: string,
  key: string | null | undefined,
  rpcOverride?: IdempotencyRpc,
): Promise<DurableIdempotencyClaim> {
  if (!key) return noopClaim("no_key", false);
  if (!KEY_PATTERN.test(key)) return { state: "invalid_key" };

  const rpc: IdempotencyRpc =
    rpcOverride ??
    ((name, args) =>
      supabase.rpc(name, args) as PromiseLike<RpcResult>);
  const keyHash = hashIdempotencyKey(key);

  const { data, error } = await rpc("claim_api_idempotency", {
    p_scope: scope,
    p_key_hash: keyHash,
  });
  if (error) {
    if (isMissingFunction(error)) {
      // 0029 not applied yet: Stage 3 behaviour, honestly labelled
      // durable:false. Never a silent free pass beyond that.
      const fallback = generationIdempotencyGuard().claim(scope, userId, key);
      if (fallback.state === "duplicate_in_flight") {
        return { state: "duplicate_in_flight" };
      }
      if (fallback.state === "duplicate_completed") {
        return {
          state: "duplicate_completed",
          originalStatus: null,
          originalCode: null,
        };
      }
      if (fallback.state === "claimed") {
        let settled = false;
        return {
          state: "claimed",
          durable: false,
          bindReservation: () => {},
          settle: async (delivered) => {
            if (settled) return;
            settled = true;
            fallback.settle(delivered);
          },
        };
      }
      return noopClaim("no_key", false);
    }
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
    bindReservation: (id) => {
      if (typeof id === "string" && TOKEN_PATTERN.test(id)) {
        reservationId = id;
      }
    },
    settle: async (delivered, options) => {
      if (settled) return;
      settled = true;
      const status =
        options?.status ??
        (delivered ? 200 : 500);
      const code =
        options?.code && CODE_PATTERN.test(options.code)
          ? options.code
          : delivered
            ? "ok"
            : "failed";
      // One retry: a lost settle leaves the key claimed until its
      // lease expires, refusing honest retries as in-flight. The
      // settle RPC itself is idempotent for same token+outcome.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await rpc("settle_api_idempotency", {
          p_scope: scope,
          p_key_hash: keyHash,
          p_claim_token: claimToken,
          p_outcome: delivered ? "completed" : "failed",
          p_response_status:
            Number.isInteger(status) && status >= 100 && status <= 599
              ? status
              : null,
          p_response_code: code,
          p_reservation_id: reservationId,
        });
        if (!result.error) return;
        if (isMissingFunction(result.error)) return;
        if (attempt === 1) {
          console.error("Idempotency settle failed", {
            scope,
            code: result.error.code,
          });
        }
      }
    },
  };
}

/** Response body for a refused claim; null when the route may run. */
export function idempotencyRefusal(
  claim: DurableIdempotencyClaim,
): { status: number; body: Record<string, unknown> } | null {
  switch (claim.state) {
    case "claimed":
    case "no_key":
      return null;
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
    case "invalid_key":
      return {
        status: 400,
        body: {
          error: "That request key was not valid. Please try again.",
          code: "invalid_idempotency_key",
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
