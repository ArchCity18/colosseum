import type { SupabaseClient } from "@supabase/supabase-js";
import { parseAiCreditsStatus, type AiCreditsStatus, type AiFeature } from "./ai-credits";

export type { AiFeature } from "./ai-credits";
export type AiLimitResult = "allowed" | "limited" | "unavailable";

export async function consumeAiRequest(
  supabase: SupabaseClient,
  feature: AiFeature
): Promise<AiLimitResult> {
  const { data, error } = await supabase.rpc("consume_ai_request", { p_feature: feature });
  if (error) {
    // Avoid logging user content, credentials, or database response bodies.
    console.error("AI rate limit check failed", { feature, code: error.code });
    return "unavailable";
  }
  return data === true ? "allowed" : "limited";
}

/**
 * Result of an atomic multi-credit charge (migration 0021).
 * `reservationId` is the refund handle: it must stay server-side and
 * never be returned to the browser, or a student could refund a
 * generation they actually received. It is null when the charge was
 * refused, and also when the pre-0021 fallback path charged staged
 * single credits (those cannot be refunded).
 */
export type AiUnitsResult = {
  result: AiLimitResult;
  reservationId: string | null;
  /** Credits actually charged (0 when limited/unavailable). */
  charged: number;
  /**
   * True only on the pre-0021 fallback path, where `charged` may be
   * less than the requested units (staged single credits, at least
   * the 1-credit gate). Callers top up the remainder later, exactly
   * as staged charging did before 0021.
   */
  staged: boolean;
};

function isMissingFunction(error: { code?: string; message?: string }): boolean {
  return (
    error.code === "PGRST202" ||
    error.code === "42883" ||
    /consume_ai_request_units|refund_ai_request_units|schema cache/i.test(error.message ?? "")
  );
}

/**
 * Charge `units` credits all-or-nothing via consume_ai_request_units
 * (migration 0021): either the full price is charged in one locked
 * step or nothing is. This replaces staged charging (1 up front, the
 * rest later) for AI Council (3) and Textbook Mode (2), whose race
 * near the hourly cap could hand out a verdict/chapter for fewer
 * credits than the price.
 *
 * If migration 0021 has not been applied yet, fall back to staged
 * single-credit charges so the feature keeps working exactly as
 * before (with the old race, and no refunds) instead of breaking
 * until the operator applies the migration. The fallback is only for
 * a missing function; any other error is "unavailable", never a
 * silent free pass.
 */
export async function consumeAiRequestUnits(
  supabase: SupabaseClient,
  feature: AiFeature,
  units: number
): Promise<AiUnitsResult> {
  if (!Number.isInteger(units) || units < 1) {
    return { result: "unavailable", reservationId: null, charged: 0, staged: false };
  }
  const { data, error } = await supabase.rpc("consume_ai_request_units", {
    p_feature: feature,
    p_units: units,
  });
  if (error) {
    if (!isMissingFunction(error)) {
      console.error("AI rate limit check failed", { feature, code: error.code });
      return { result: "unavailable", reservationId: null, charged: 0, staged: false };
    }
    // Pre-0021 fallback: staged singles. If at least the gate credit
    // landed, proceed as staged charging always did and let the
    // caller top up; charging partial credits and then refusing
    // generation would take credits for nothing.
    let charged = 0;
    for (let index = 0; index < units; index += 1) {
      const single = await consumeAiRequest(supabase, feature);
      if (single !== "allowed") {
        if (charged === 0) return { result: single, reservationId: null, charged, staged: true };
        break;
      }
      charged += 1;
    }
    return { result: "allowed", reservationId: null, charged, staged: true };
  }
  const row = (Array.isArray(data) ? data[0] : data) as
    | { allowed?: unknown; reservation_id?: unknown }
    | null;
  if (!row || typeof row.allowed !== "boolean") {
    console.error("AI rate limit check failed", { feature, code: "bad-shape" });
    return { result: "unavailable", reservationId: null, charged: 0, staged: false };
  }
  if (!row.allowed) return { result: "limited", reservationId: null, charged: 0, staged: false };
  return {
    result: "allowed",
    reservationId: typeof row.reservation_id === "string" ? row.reservation_id : null,
    charged: units,
    staged: false,
  };
}

/**
 * Refund up to `units` credits against a reservation from
 * consumeAiRequestUnits. The database caps the refund at what that
 * reservation charged and has not yet refunded, so this can never
 * mint credit. Returns how many units were actually refunded; 0 for
 * a missing reservation (including the pre-0021 fallback path) or
 * any error -- a failed refund overcharges the student by at most
 * the units at stake, it never blocks delivering finished work.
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
    if (!isMissingFunction(error)) {
      console.error("AI credit refund failed", { feature, code: error.code });
    }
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
