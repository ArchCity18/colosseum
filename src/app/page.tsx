import Link from "next/link";
import { redirect } from "next/navigation";
import {
  ArrowRight,
  BookOpen,
  CalendarDays,
  ChartNoAxesCombined,
  Clock3,
  Layers3,
  MessageSquare,
  Plus,
  ShieldCheck,
  UsersRound,
} from "lucide-react";
import { createClient } from "@/lib/supabase/server";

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

function shortDate(value: string | null) {
  return value
    ? new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(new Date(value))
    : "No due date";
}

export default async function Home() {
  const now = new Date();
  const supabase = await createClient();
  if (!supabase) redirect("/welcome");
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/welcome");

  let groups: Group[] = [];
  let tasks: Task[] = [];
  let activities: Activity[] = [];
  let courseCount = 0;
  let studyHours = 0;
  let flashcardMastery: number | null = null;
  let verifiedCgpa: number | null = null;
  let dataError = false;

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

  groups = ((groupRows.data ?? []) as unknown as { study_groups: Group | null }[])
    .flatMap((row) => (row.study_groups ? [row.study_groups] : []))
    .slice(0, 4);
  tasks = (taskRows.data ?? []) as Task[];
  activities = (activityData ?? []) as unknown as Activity[];
  courseCount = courseTotal ?? 0;

  const verifiedCourses = academicRows ?? [];
  const verifiedCredits = verifiedCourses
    .filter((row) => row.is_included)
    .reduce((sum, row) => sum + Number(row.credits), 0);
  if (verifiedCredits) {
    verifiedCgpa =
      verifiedCourses
        .filter((row) => row.is_included)
        .reduce((sum, row) => sum + Number(row.credits) * Number(row.grade_points), 0) / verifiedCredits;
  }

  studyHours =
    (sessions ?? []).reduce(
      (sum, row) => sum + Math.max(0, new Date(row.ended_at as string).getTime() - new Date(row.started_at).getTime()),
      0
    ) / 3600000;

  const latestReviews = new Map<string, number>();
  for (const review of reviews ?? []) {
    if (!latestReviews.has(review.flashcard_id)) latestReviews.set(review.flashcard_id, review.rating);
  }
  if (latestReviews.size) {
    flashcardMastery = Math.round(
      ([...latestReviews.values()].filter((rating) => rating >= 2).length / latestReviews.size) * 100
    );
  }

  dataError = !!(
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
    <>
      <header className="dashboard-header">
        <div>
          <h1>{greetingLabel(now, greetingName)}</h1>
          <p className="dashboard-date">{dateLabel(now)}</p>
        </div>
        <div className="dashboard-actions">
          <Link className="button button-secondary" href="/academic">
            Academic record
          </Link>
          <Link className="button button-primary" href="/groups">
            <Plus size={15} /> Study group
          </Link>
        </div>
      </header>

      {dataError && (
        <div role="status" className="notice">
          <ShieldCheck size={16} />
          <span>Some workspace data could not be loaded. Refresh to try again.</span>
        </div>
      )}

      <section className="stat-grid">
        <Link className="stat-card" href="/courses">
          <div className="stat-label">
            <span>Courses</span>
            <BookOpen size={15} />
          </div>
          <div className="stat-value">
            {courseCount}
            <span className="stat-context">active</span>
          </div>
          <div className="stat-foot">
            <span>In your groups</span>
            <span className="inline-arrow">
              <ArrowRight size={14} />
            </span>
          </div>
        </Link>

        <Link className="stat-card" href="/planner">
          <div className="stat-label">
            <span>Study time</span>
            <Clock3 size={15} />
          </div>
          <div className="stat-value">
            {studyHours.toFixed(1)}
            <span className="stat-context">hrs / 30d</span>
          </div>
          <div className="stat-foot">
            <span>Completed sessions</span>
            <span className="inline-arrow">
              <ArrowRight size={14} />
            </span>
          </div>
        </Link>

        <Link className="stat-card" href="/flashcards">
          <div className="stat-label">
            <span>Flashcards</span>
            <Layers3 size={15} />
          </div>
          <div className="stat-value">
            {flashcardMastery !== null ? `${flashcardMastery}%` : "—"}
            <span className="stat-context">{flashcardMastery !== null ? "retained" : "no reviews"}</span>
          </div>
          <div className="stat-foot">
            <span>Rated Good or Easy</span>
            <span className="inline-arrow">
              <ArrowRight size={14} />
            </span>
          </div>
        </Link>

        <Link className="stat-card gpa-card-link" href="/academic#grade-summary">
          <div className="stat-label">
            <span>Verified CGPA</span>
            <ChartNoAxesCombined size={15} />
          </div>
          <div className="stat-value">
            {verifiedCgpa?.toFixed(2) ?? "—"}
            <span className="stat-context">{verifiedCgpa === null ? "unverified" : "verified"}</span>
          </div>
          <div className="stat-foot">
            <span>Private record</span>
            <span className="inline-arrow">
              <ArrowRight size={14} />
            </span>
          </div>
        </Link>
      </section>

      <section className="content-grid">
        <div className="primary-column">
          <article className="panel">
            <div className="panel-heading">
              <h2>Study groups</h2>
              <Link className="subtle-button" href="/groups">
                View all <ArrowRight size={14} />
              </Link>
            </div>

            {groups.length ? (
              <div className="group-list">
                {groups.map((group) => (
                  <Link className="group-row group-row-link" href={`/groups/${group.id}`} key={group.id}>
                    <div className="group-monogram">{group.name.slice(0, 2).toUpperCase()}</div>
                    <div className="group-main">
                      <div className="group-title">{group.name}</div>
                      <div className="group-sub">
                        <span>{group.description || "Study group"}</span>
                        <i />
                        <span>Created {shortDate(group.created_at)}</span>
                      </div>
                    </div>
                    <ArrowRight className="row-arrow" size={16} />
                  </Link>
                ))}
              </div>
            ) : (
              <div className="empty-state">
                <UsersRound size={20} />
                <strong>No study groups yet</strong>
                <span>Create a group or join one with an invite code.</span>
              </div>
            )}

            <Link className="panel-footer-action" href="/groups">
              <Plus size={15} /> Create or join a group
            </Link>
          </article>

          <article className="panel">
            <div className="panel-heading">
              <div>
                <h2>Academic record</h2>
                <p className="panel-description">
                  Track course grades, calculate your GPA, and model future terms privately.
                </p>
              </div>
            </div>
            <div className="academic-callout-row">
              <p>Grades you enter stay private to your account and separate from study groups.</p>
              <Link className="button button-secondary" href="/academic">
                Open record
              </Link>
            </div>
          </article>
        </div>

        <div className="secondary-column">
          <article className="panel">
            <div className="panel-heading">
              <h2>Upcoming tasks</h2>
              <Link className="subtle-button" href="/planner">
                Planner <ArrowRight size={14} />
              </Link>
            </div>

            {tasks.length ? (
              <div className="task-list">
                {tasks.map((task) => (
                  <div className="task-row" key={task.id}>
                    <span className="task-check" />
                    <div>
                      <strong>{task.title}</strong>
                      <span>Due {shortDate(task.due_at)}</span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="empty-state">
                <CalendarDays size={20} />
                <span>No upcoming tasks.</span>
              </div>
            )}

            <Link className="panel-footer-action" href="/planner">
              <Plus size={15} /> Add task
            </Link>
          </article>

          <article className="panel">
            <div className="panel-heading">
              <h2>Recent activity</h2>
            </div>

            {activities.length ? (
              <div className="activity-list">
                {activities.map((activity) => (
                  <div className="activity-row" key={activity.id}>
                    <div className="activity-icon">
                      <MessageSquare size={15} />
                    </div>
                    <div>
                      <strong>{activity.study_groups?.name ?? "Study group"}</strong>
                      <span>{activity.body}</span>
                      <small>{shortDate(activity.created_at)}</small>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="empty-state">
                <MessageSquare size={20} />
                <span>Group messages and shared files will appear here.</span>
              </div>
            )}
          </article>
        </div>
      </section>
    </>
  );
}
