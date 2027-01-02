import type { SupabaseClient } from "@supabase/supabase-js";
import { parseAiCreditsStatus, type AiCreditsStatus, type AiFeature } from "./ai-credits";

export type { AiFeature } from "./ai-credits";
export type AiLimitResult = "allowed" | "limited" | "unavailable";

/**
 * Result of an atomic multi-credit charge (migration 0021).
 * `reservationId` is the refund handle: it must stay server-side and
 * never be returned to the browser, or a student could refund a
 * generation they actually received. It is null when the charge was
 * refused.
 */
export type AiUnitsResult = {
  result: AiLimitResult;
  reservationId: string | null;
  /** Credits actually charged (0 when limited/unavailable). */
  charged: number;
};

/**
 * Charge `units` credits all-or-nothing via consume_ai_request_units
 * (migration 0021): either the full price is charged in one locked
 * step or nothing is. This replaces staged charging (1 up front, the
 * rest later) for AI Council (3) and Textbook Mode (2), whose race
 * near the hourly cap could hand out a verdict/chapter for fewer
 * credits than the price.
 *
 * Fail closed (red-team Stage C): if the atomic-charge RPC is
 * missing (migration drift) or errors, the result is "unavailable"
 * and the route refuses before charging. There is no staged
 * single-credit fallback any more — it silently downgraded atomic
 * charging and made refunds impossible.
 */
export async function consumeAiRequestUnits(
  supabase: SupabaseClient,
  feature: AiFeature,
  units: number
): Promise<AiUnitsResult> {
  if (!Number.isInteger(units) || units < 1) {
    return { result: "unavailable", reservationId: null, charged: 0 };
  }
  const { data, error } = await supabase.rpc("consume_ai_request_units", {
    p_feature: feature,
    p_units: units,
  });
  if (error) {
    console.error("AI rate limit check failed", { feature, code: error.code });
    return { result: "unavailable", reservationId: null, charged: 0 };
  }
  const row = (Array.isArray(data) ? data[0] : data) as
    | { allowed?: unknown; reservation_id?: unknown; rate_limited?: unknown }
    | null;
  if (!row || typeof row.allowed !== "boolean") {
    console.error("AI rate limit check failed", { feature, code: "bad-shape" });
    return { result: "unavailable", reservationId: null, charged: 0 };
  }
  // DB RPC rate limit (0031): not a credit limit — refuse as
  // unavailable before charging rather than claim credits ran out.
  if (row.rate_limited === true) {
    return { result: "unavailable", reservationId: null, charged: 0 };
  }
  if (!row.allowed) return { result: "limited", reservationId: null, charged: 0 };
  return {
    result: "allowed",
    reservationId: typeof row.reservation_id === "string" ? row.reservation_id : null,
    charged: units,
  };
}

/**
 * Refund up to `units` credits against a reservation from
 * consumeAiRequestUnits. The database caps the refund at what that
 * reservation charged and has not yet refunded, so this can never
 * mint credit. Returns how many units were actually refunded; 0 for
 * a missing reservation or any error — a failed refund means the
 * charge stands, and callers must settle idempotency accordingly
 * (never release the key).
 */
export async function refundAiRequestUnits(
  supabase: SupabaseClient,
  feature: AiFeature,
  units: number,
  reservationId: string | null
): Promise<number> {
  if (!reservationId || !Number.isInteger(units) || units < 1) return 0;
  const { data, error } = await supabase.rpc("refund_ai_request_units", {
    p_feature: feature,
    p_units: units,
    p_reservation_id: reservationId,
  });
  if (error) {
    console.error("AI credit refund failed", { feature, code: error.code });
    return 0;
  }
  const refunded = Number(data);
  return Number.isInteger(refunded) && refunded > 0 ? Math.min(refunded, units) : 0;
}

/**
 * The signed-in user's own remaining credits for the current hour, via the
 * read-only peek_ai_request RPC (migration 0017). Never consumes. Returns
 * null when the status cannot be read (e.g. migration not applied yet) so
 * callers show "unavailable" instead of invented numbers.
 */
export async function peekAiCredits(
  supabase: SupabaseClient,
  feature: AiFeature
): Promise<AiCreditsStatus | null> {
  const { data, error } = await supabase.rpc("peek_ai_request", { p_feature: feature });
  if (error) {
    console.error("AI credit peek failed", { feature, code: error.code });
    return null;
  }
  const row = Array.isArray(data) ? data[0] : data;
  const status = parseAiCreditsStatus(row);
  return status && status.feature === feature ? status : null;
}
