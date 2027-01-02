import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { reportServerError } from "@/lib/observability";
import type { LocalResult } from "@/lib/local-workspace";
import {
  API_BODY_CAPS, bodyTooLargeBody, readJsonBody,
} from "@/lib/api-reliability";

const recordSchema = z.object({
  id: z.string().min(1).max(120),
  term: z.string().trim().min(1).max(80),
  code: z.string().trim().max(30).default(""),
  course: z.string().trim().min(1).max(160),
  credits: z.number().positive().max(30),
  grade: z.string().trim().min(1).max(12),
  points: z.number().min(0).max(1000),
  included: z.boolean(),
  status: z.enum(["completed", "repeated", "resit", "withdrawn", "incomplete"]).default("completed"),
  createdAt: z.string().datetime().optional(),
});

const payloadSchema = z.object({ records: z.array(recordSchema).max(500) });
const deleteSchema = z.object({ ids: z.array(z.string().min(1).max(120)).min(1).max(500) });

async function getUser(request: NextRequest) {
  const supabase = await createClient(request);
  if (!supabase) return { error: NextResponse.json({ error: "Academic account storage is not configured." }, { status: 503 }) };
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) return { error: NextResponse.json({ error: "Sign in to access academic account storage." }, { status: 401 }) };
  if (requestBearerNeedsMfa(request, user)) {
    return { error: NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 }) };
  }
  return { supabase, user };
}

export async function GET(request: NextRequest) {
  if (request.headers.get("origin") && !isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request could not be verified." }, { status: 403 });
  }
  const auth = await getUser(request);
  if ("error" in auth) return auth.error;

  const { data, error } = await auth.supabase
    .from("academic_terms")
    .select("id,label,status,academic_courses(id,client_id,term_id,code,name,credits,grade,grade_points,is_included,course_status,created_at)")
    .eq("user_id", auth.user.id)
    .order("created_at", { ascending: true });
  if (error) {
    void reportServerError("academic_records.load_failed", error, { route: "/api/academic-records", operation: "load" });
    return NextResponse.json({ error: "Could not load your academic account records. Please try again." }, { status: 500 });
  }

  const records = (data ?? []).flatMap((term) => {
    const courses = term.academic_courses as unknown as Array<{
      id: string; client_id: string | null; term_id: string; code: string; name: string; course_status: string;
      credits: number; grade: string | null; grade_points: number | null; is_included: boolean; created_at: string;
    }>;
    return courses.filter((course) => course.grade !== null && course.grade_points !== null).map((course) => ({
      id: course.client_id || course.id,
      term: term.label,
      code: course.code,
      course: course.name,
      credits: Number(course.credits),
      grade: course.grade as string,
      points: Number(course.grade_points),
      status: course.course_status as LocalResult["status"],
      forceExcluded: !course.is_included,
      verified: false,
      source: "account" as const,
      createdAt: course.created_at,
    }));
  });
  return NextResponse.json({ records });
}

export async function POST(request: NextRequest) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request could not be verified." }, { status: 403 });
  }
  const auth = await getUser(request);
  if ("error" in auth) return auth.error;

  const read = await readJsonBody(request, API_BODY_CAPS.academicRecords, AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]));
  if (!read.ok) {
    if (read.kind === "too_large") {
      return NextResponse.json(
        bodyTooLargeBody("That set of records is too large to save at once.", read.maxBytes),
        { status: 413 });
    }
    return NextResponse.json({ error: "Could not read academic records." }, { status: 400 });
  }
  const body: unknown = read.value;
  const parsed = payloadSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Check the result values and try saving again." }, { status: 400 });

  const ids = parsed.data.records.map((record) => record.id);
  if (new Set(ids).size !== ids.length) {
    return NextResponse.json({ error: "The same record appears more than once. Refresh and try saving again." }, { status: 400 });
  }

  // One RPC = one database transaction, so a failure cannot leave half the
  // terms saved. See migration 0014_review_hardening.sql.
  const { data: savedCount, error } = await auth.supabase.rpc("save_academic_records", {
    p_records: parsed.data.records,
  });
  if (error) {
    void reportServerError("academic_records.save_failed", error, { route: "/api/academic-records", operation: "save" });
    return NextResponse.json({ error: "Could not save those records to your account. Please try again." }, { status: 500 });
  }

  return NextResponse.json({ saved: ids, count: typeof savedCount === "number" ? savedCount : ids.length });
}

export async function DELETE(request: NextRequest) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request could not be verified." }, { status: 403 });
  }
  const auth = await getUser(request);
  if ("error" in auth) return auth.error;
  const read = await readJsonBody(request, API_BODY_CAPS.academicRecords, AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]));
  if (!read.ok) {
    if (read.kind === "too_large") {
      return NextResponse.json(
        bodyTooLargeBody("That deletion request is too large.", read.maxBytes),
        { status: 413 });
    }
    return NextResponse.json({ error: "Could not read the deletion request." }, { status: 400 });
  }
  const body: unknown = read.value;
  const parsed = deleteSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Select valid account records to remove." }, { status: 400 });
  const { data: deleted, error } = await auth.supabase.from("academic_courses")
    .delete().eq("user_id", auth.user.id).in("client_id", parsed.data.ids)
    .select("client_id");
  if (error) {
    void reportServerError("academic_records.delete_failed", error, { route: "/api/academic-records", operation: "delete" });
    return NextResponse.json({ error: "Could not remove those account records." }, { status: 500 });
  }
  return NextResponse.json({ deleted: deleted?.length ?? 0 });
}
