import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { DashboardOverview } from "@/components/dashboard-overview";

type Group = { id: string; name: string; description: string | null; created_at: string };
type Task = { id: string; title: string; due_at: string | null; completed_at: string | null };
type Activity = { id: string; body: string; created_at: string; study_groups: { name: string } | null };

function dateLabel(date: Date) {
  return new Intl.DateTimeFormat("en", {
    weekday: "long",
    month: "long",
    day: "numeric",
  }).format(date);
}

function greetingLabel(date: Date, name: string) {
  const hour = date.getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  return name ? `${greeting}, ${name}` : greeting;
}

export default async function Home() {
  const now = new Date();
  const supabase = await createClient();
  if (!supabase) redirect("/welcome");
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/welcome");

  const greetingName = String(user.user_metadata?.display_name || user.email?.split("@")[0] || "").split(
    /[ ._-]/
  )[0];

  const [groupRows, taskRows, memberships] = await Promise.all([
    supabase.from("group_members").select("study_groups(id,name,description,created_at)").eq("user_id", user.id),
    supabase
      .from("study_tasks")
      .select("id,title,due_at,completed_at")
      .eq("user_id", user.id)
      .is("completed_at", null)
      .order("due_at", { ascending: true })
      .limit(4),
    supabase.from("group_members").select("group_id").eq("user_id", user.id),
  ]);

  const groupIds = [...new Set((memberships.data ?? []).map((row) => row.group_id))];
  const [
    { data: activityData, error: activityError },
    { count: courseTotal, error: courseError },
    { data: academicRows, error: academicError },
    { data: sessions, error: sessionError },
    { data: reviews, error: reviewError },
  ] = await Promise.all([
    groupIds.length
      ? supabase
          .from("messages")
          .select("id,body,created_at,study_groups(name)")
          .in("group_id", groupIds)
          .order("created_at", { ascending: false })
          .limit(4)
      : Promise.resolve({ data: [], error: null }),
    groupIds.length
      ? supabase.from("courses").select("id", { count: "exact", head: true }).in("group_id", groupIds)
      : Promise.resolve({ count: 0, error: null }),
    supabase
      .from("academic_courses")
      .select("credits,grade_points,is_included,academic_terms!inner(status)")
      .eq("user_id", user.id)
      .eq("academic_terms.status", "verified")
      .not("grade_points", "is", null),
    supabase
      .from("study_sessions")
      .select("started_at,ended_at")
      .eq("user_id", user.id)
      .not("ended_at", "is", null)
      .gte("started_at", new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString())
      .limit(500),
    supabase
      .from("flashcard_reviews")
      .select("flashcard_id,rating,reviewed_at")
      .eq("user_id", user.id)
      .order("reviewed_at", { ascending: false })
      .limit(1000),
  ]);

  const groups = ((groupRows.data ?? []) as unknown as { study_groups: Group | null }[])
    .flatMap((row) => (row.study_groups ? [row.study_groups] : []))
    .slice(0, 4);
  const tasks = (taskRows.data ?? []) as Task[];
  const activities = (activityData ?? []) as unknown as Activity[];
  const courseCount = courseTotal ?? 0;

  const verifiedCourses = academicRows ?? [];
  const verifiedCredits = verifiedCourses
    .filter((row) => row.is_included)
    .reduce((sum, row) => sum + Number(row.credits), 0);
  const verifiedCgpa = verifiedCredits
    ? verifiedCourses
        .filter((row) => row.is_included)
        .reduce((sum, row) => sum + Number(row.credits) * Number(row.grade_points), 0) / verifiedCredits
    : null;

  const studyHours =
    (sessions ?? []).reduce(
      (sum, row) => sum + Math.max(0, new Date(row.ended_at as string).getTime() - new Date(row.started_at).getTime()),
      0
    ) / 3600000;

  const latestReviews = new Map<string, number>();
  for (const review of reviews ?? []) {
    if (!latestReviews.has(review.flashcard_id)) latestReviews.set(review.flashcard_id, review.rating);
  }
  const flashcardMastery = latestReviews.size
    ? Math.round(([...latestReviews.values()].filter((rating) => rating >= 2).length / latestReviews.size) * 100)
    : null;

  const dataError = !!(
    groupRows.error ||
    taskRows.error ||
    memberships.error ||
    activityError ||
    courseError ||
    academicError ||
    sessionError ||
    reviewError
  );

  return (
    <DashboardOverview
      greeting={greetingLabel(now, greetingName)}
      dateText={dateLabel(now)}
      groups={groups}
      tasks={tasks}
      activities={activities}
      courseCount={courseCount}
      studyHours={studyHours}
      flashcardMastery={flashcardMastery}
      verifiedCgpa={verifiedCgpa}
      verifiedCredits={verifiedCredits}
      dataError={dataError}
    />
  );
}
