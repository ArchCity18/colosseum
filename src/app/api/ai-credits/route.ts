import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { peekAiCredits } from "@/lib/ai-rate-limit";
import { isAiFeature } from "@/lib/ai-credits";

export const runtime = "nodejs";

/**
 * Read-only: the signed-in user's own remaining AI credits this hour.
 * Backed by peek_ai_request (migration 0017), which filters to auth.uid()
 * and never consumes. 503 (not fake numbers) when the status is unreadable,
 * e.g. before the migration is applied.
 */
export async function GET(request: NextRequest) {
  const feature = request.nextUrl.searchParams.get("feature");
  if (!isAiFeature(feature)) {
    return NextResponse.json({ error: "Unknown credit type." }, { status: 400 });
  }
  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ error: "Sign-in service is not configured." }, { status: 503 });
  const { data: authData, error: authError } = await supabase.auth.getUser();
  if (authError || !authData.user) {
    return NextResponse.json({ error: "Please sign in again to see your credits." }, { status: 401 });
  }
  const status = await peekAiCredits(supabase, feature);
  if (!status) {
    return NextResponse.json(
      { error: "Credit status is unavailable right now." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  return NextResponse.json(status, { headers: { "Cache-Control": "no-store" } });
}
