import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { DashboardOverview } from "@/components/dashboard-overview";

type Group = { id: string; name: string; description: string | null; created_at: string };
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

  // Server-owned data only: shared groups, their activity, and academic
  // records saved to the account. Planner tasks, courses, decks, and quizzes
  // are browser-owned today and are read by the dashboard from local storage,
  // so the two sources are never silently mixed for the same domain.
  const memberships = await supabase
    .from("group_members")
    .select("group_id, study_groups(id,name,description,created_at)")
    .eq("user_id", user.id);
  const membershipRows = (memberships.data ?? []) as unknown as {
    group_id: string;
    study_groups: Group | null;
  }[];
  const groupIds = [...new Set(membershipRows.map((row) => row.group_id))];
  const groups = membershipRows
    .flatMap((row) => (row.study_groups ? [row.study_groups] : []))
    .slice(0, 4);

  const [
    { data: activityData, error: activityError },
    { data: academicRows, error: academicError },
  ] = await Promise.all([
    groupIds.length
      ? supabase
          .from("messages")
          .select("id,body,created_at,study_groups(name)")
          .in("group_id", groupIds)
          .order("created_at", { ascending: false })
          .limit(4)
      : Promise.resolve({ data: [], error: null }),
    supabase
      .from("academic_courses")
      .select("credits,grade_points,is_included,course_status")
      .eq("user_id", user.id)
      .not("grade_points", "is", null),
  ]);

  const activities = (activityData ?? []) as unknown as Activity[];
  const accountCourses = (academicRows ?? []).filter(
    (row) => row.is_included && row.course_status !== "withdrawn" && row.course_status !== "incomplete"
  );
  const accountCredits = accountCourses.reduce((sum, row) => sum + Number(row.credits), 0);
  const accountCgpa = accountCredits
    ? accountCourses.reduce((sum, row) => sum + Number(row.credits) * Number(row.grade_points), 0) /
      accountCredits
    : null;

  return (
    <DashboardOverview
      greeting={greetingLabel(now, greetingName)}
      dateText={dateLabel(now)}
      groups={groups}
      activities={activities}
      accountCgpa={accountCgpa}
      accountCredits={accountCredits}
      dataError={Boolean(memberships.error || activityError || academicError)}
    />
  );
}
