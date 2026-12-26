import { NextResponse } from "next/server";
import { buildHealthPayload } from "@/lib/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Tiny health endpoint for keep-alive pings (cron-job.org) and uptime
 * checks. The body stays around a hundred bytes — ok, deploy version,
 * uptime, and configured-or-not booleans (never secret values) — well
 * under ping-service response-size limits that a full page exceeds.
 */
export function GET() {
  return NextResponse.json(buildHealthPayload(), {
    headers: { "Cache-Control": "no-store" },
  });
}

export function HEAD() {
  return new NextResponse(null, {
    status: 200,
    headers: { "Cache-Control": "no-store" },
  });
}
