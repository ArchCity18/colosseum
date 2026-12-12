import type { SupabaseClient } from "@supabase/supabase-js";

export type AiFeature = "assistant" | "textbook_pdf" | "transcript_extract";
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
