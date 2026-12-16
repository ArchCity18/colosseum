import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Tiny health endpoint for keep-alive pings (cron-job.org) and uptime
 * checks. The response body is a few bytes, well under ping-service
 * response-size limits that a full page exceeds.
 */
export function GET() {
  return NextResponse.json(
    { ok: true },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export function HEAD() {
  return new NextResponse(null, {
    status: 200,
    headers: { "Cache-Control": "no-store" },
  });
}
