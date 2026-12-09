import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import type { LocalResult } from "@/lib/local-workspace";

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

async function getUser() {
  const supabase = await createClient();
  if (!supabase) return { error: NextResponse.json({ error: "Academic account storage is not configured." }, { status: 503 }) };
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) return { error: NextResponse.json({ error: "Sign in to access academic account storage." }, { status: 401 }) };
  return { supabase, user };
}

export async function GET(request: NextRequest) {
  if (request.headers.get("origin") && request.headers.get("origin") !== request.nextUrl.origin) {
    return NextResponse.json({ error: "This request could not be verified." }, { status: 403 });
  }
  const auth = await getUser();
  if ("error" in auth) return auth.error;

  const { data, error } = await auth.supabase
    .from("academic_terms")
    .select("id,label,status,academic_courses(id,client_id,term_id,code,name,credits,grade,grade_points,is_included,course_status,created_at)")
    .eq("user_id", auth.user.id)
    .order("created_at", { ascending: true });
  if (error) return NextResponse.json({ error: "Could not load academic account records. Apply migration 0011_academic_account_access.sql and confirm the academic RLS policies." }, { status: 403 });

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
  if (request.headers.get("origin") !== request.nextUrl.origin) {
    return NextResponse.json({ error: "This request could not be verified." }, { status: 403 });
  }
  const auth = await getUser();
  if ("error" in auth) return auth.error;

  let body: unknown;
  try { body = await request.json(); }
  catch { return NextResponse.json({ error: "Could not read academic records." }, { status: 400 }); }
  const parsed = payloadSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Check the result values and try saving again." }, { status: 400 });

  const grouped = new Map<string, typeof parsed.data.records>();
  for (const record of parsed.data.records) {
    const rows = grouped.get(record.term) ?? [];
    rows.push(record);
    grouped.set(record.term, rows);
  }

  const saved = new Set<string>();
  for (const [label, records] of grouped) {
    let { data: term, error: termError } = await auth.supabase
      .from("academic_terms")
      .select("id")
      .eq("user_id", auth.user.id)
      .eq("label", label)
      .maybeSingle();
    if (!term && !termError) {
      const inserted = await auth.supabase.from("academic_terms")
        .insert({ user_id: auth.user.id, label, status: "draft" })
        .select("id")
        .single();
      term = inserted.data;
      termError = inserted.error;
    }
    if (termError || !term) {
      return NextResponse.json({ error: `Could not save the term “${label}”. Check migration 0011 and academic table access.` }, { status: 403 });
    }

    const rows = records.map((record) => ({
      user_id: auth.user.id,
      term_id: term.id,
      client_id: record.id,
      code: record.code,
      name: record.course,
      credits: record.credits,
      grade: record.grade,
      grade_points: record.points,
      is_included: record.included,
      course_status: record.status,
    }));
    const { error } = await auth.supabase.from("academic_courses")
      .upsert(rows, { onConflict: "user_id,client_id" });
    if (error) return NextResponse.json({ error: `Could not save courses for “${label}”. Check migration 0011 and academic table access.` }, { status: 403 });
    records.forEach((record) => saved.add(record.id));
  }

  return NextResponse.json({ saved: [...saved], count: saved.size });
}

export async function DELETE(request: NextRequest) {
  if (request.headers.get("origin") !== request.nextUrl.origin) {
    return NextResponse.json({ error: "This request could not be verified." }, { status: 403 });
  }
  const auth = await getUser();
  if ("error" in auth) return auth.error;
  let body: unknown;
  try { body = await request.json(); }
  catch { return NextResponse.json({ error: "Could not read the deletion request." }, { status: 400 }); }
  const parsed = deleteSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Select valid account records to remove." }, { status: 400 });
  const { error } = await auth.supabase.from("academic_courses")
    .delete().eq("user_id", auth.user.id).in("client_id", parsed.data.ids);
  if (error) return NextResponse.json({ error: "Could not remove those account records." }, { status: 403 });
  return NextResponse.json({ deleted: parsed.data.ids.length });
}
