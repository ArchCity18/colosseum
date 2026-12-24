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
