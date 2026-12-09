"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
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
  Sparkles,
  TrendingDown,
  TrendingUp,
  Upload,
  UsersRound,
} from "lucide-react";
import { DEFAULT_ACADEMIC_SETTINGS, evaluateAcademicRecords } from "@/lib/academic";
import { readWorkspace, WorkspaceData } from "@/lib/local-workspace";

type ServerGroup = { id: string; name: string; description: string | null; created_at: string };
type ServerTask = { id: string; title: string; due_at: string | null; completed_at: string | null };
type ServerActivity = { id: string; body: string; created_at: string; study_groups: { name: string } | null };

type DashboardProps = {
  greeting: string;
  dateText: string;
  groups: ServerGroup[];
  tasks: ServerTask[];
  activities: ServerActivity[];
  courseCount: number;
  studyHours: number;
  flashcardMastery: number | null;
  verifiedCgpa: number | null;
  verifiedCredits: number | null;
  dataError: boolean;
};

const quickActions = [
  { label: "Create study group", href: "/groups", icon: UsersRound },
  { label: "Upload resource", href: "/resources", icon: Upload },
  { label: "Create flashcards", href: "/flashcards", icon: Layers3 },
  { label: "Start quiz", href: "/quizzes", icon: BookOpen },
  { label: "Ask AI assistant", href: "/assistant", icon: Sparkles },
  { label: "Upload academic results", href: "/academic", icon: ChartNoAxesCombined },
  { label: "Add study task", href: "/planner", icon: CalendarDays },
];

function shortDate(value: string | null) {
  return value
    ? new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(new Date(value))
    : "No due date";
}

export function DashboardOverview(props: DashboardProps) {
  const [local, setLocal] = useState<WorkspaceData>({
    groups: [],
    tasks: [],
    courses: [],
    resources: [],
    decks: [],
    quizzes: [],
    results: [],
    academicSettings: DEFAULT_ACADEMIC_SETTINGS,
  });

  useEffect(() => {
    const sync = () => setLocal(readWorkspace());
    sync();
    window.addEventListener("colosseum:workspace", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("colosseum:workspace", sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const settings = local.academicSettings ?? DEFAULT_ACADEMIC_SETTINGS;
  const academicReport = useMemo(
    () => evaluateAcademicRecords(local.results, settings),
    [local.results, settings]
  );

  const totalCourses = props.courseCount + local.courses.length;
  const displayCgpa = props.verifiedCgpa ?? academicReport.cgpa;
  const cgpaLabel =
    props.verifiedCgpa !== null
      ? "verified CGPA"
      : academicReport.cgpa !== null
        ? academicReport.verifiedCount > 0
          ? "saved record"
          : "draft record"
        : "no results yet";

  const openLocalTasks = local.tasks.filter((t) => !t.completed);
  const combinedTasks = [
    ...props.tasks.map((t) => ({ id: t.id, title: t.title, dueAt: t.due_at })),
    ...openLocalTasks.map((t) => ({ id: t.id, title: t.title, dueAt: t.dueAt || null })),
  ].slice(0, 5);

  const displayCredits = props.verifiedCgpa !== null ? props.verifiedCredits ?? 0 : academicReport.totalCredits;
  const hasAcademicRecord = props.verifiedCgpa !== null || local.results.length > 0;

  const learningProgressValue =
    props.flashcardMastery !== null
      ? `${props.flashcardMastery}%`
      : local.decks.length + local.quizzes.length > 0
        ? `${local.decks.length + local.quizzes.length}`
        : "—";
  const learningProgressContext =
    props.flashcardMastery !== null
      ? "retained"
      : local.decks.length + local.quizzes.length > 0
        ? "study sets"
        : "no reviews yet";

  return (
    <>
      <header className="dashboard-header">
        <div>
          <h1>{props.greeting}</h1>
          <p className="dashboard-date">
            {settings.currentSemester} · {props.dateText}
          </p>
        </div>
        <div className="dashboard-actions">
          <Link className="button button-secondary" href="/academic">
            Academic intelligence
          </Link>
          <Link className="button button-primary" href="/groups">
            <Plus size={15} /> Study group
          </Link>
        </div>
      </header>

      <section className="quick-actions-strip" aria-label="Quick actions">
        {quickActions.map(({ label, href, icon: Icon }) => (
          <Link key={href} href={href} className="quick-action-chip">
            <Icon size={14} />
            <span>{label}</span>
          </Link>
        ))}
      </section>

      {props.dataError && (
        <div role="status" className="notice">
          <ShieldCheck size={16} />
          <span>Some workspace data could not be loaded. Refresh to try again.</span>
        </div>
      )}

      <section className="stat-grid">
        <Link className="stat-card" href="/courses">
          <div className="stat-label">
            <span>Active courses</span>
            <BookOpen size={15} />
          </div>
          <div className="stat-value">
            {totalCourses}
            <span className="stat-context">{totalCourses === 1 ? "course" : "courses"}</span>
          </div>
          <div className="stat-foot">
            <span>Groups &amp; personal</span>
            <span className="inline-arrow">
              <ArrowRight size={14} />
            </span>
          </div>
        </Link>

        <Link className="stat-card" href="/planner">
          <div className="stat-label">
            <span>Study activity</span>
            <Clock3 size={15} />
          </div>
          <div className="stat-value">
            {props.studyHours.toFixed(1)}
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
            <span>Learning progress</span>
            <Layers3 size={15} />
          </div>
          <div className="stat-value">
            {learningProgressValue}
            <span className="stat-context">{learningProgressContext}</span>
          </div>
          <div className="stat-foot">
            <span>Flashcards &amp; quizzes</span>
            <span className="inline-arrow">
              <ArrowRight size={14} />
            </span>
          </div>
        </Link>

        <Link className="stat-card gpa-card-link" href="/academic#grade-summary">
          <div className="stat-label">
            <span>Academic record</span>
            <ChartNoAxesCombined size={15} />
          </div>
          <div className="stat-value">
            {displayCgpa !== null ? displayCgpa.toFixed(2) : "—"}
            <span className="stat-context">{cgpaLabel}</span>
          </div>
          <div className="stat-foot">
            <span>{props.verifiedCgpa !== null ? "Verified record" : academicReport.cgpa !== null ? "Saved on this device" : "Add grades to begin"}</span>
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
              <h2>Active study groups</h2>
              <Link className="subtle-button" href="/groups">
                View all <ArrowRight size={14} />
              </Link>
            </div>

            {props.groups.length ? (
              <div className="group-list">
                {props.groups.map((group) => (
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
                <strong>No shared study groups yet</strong>
                <span>Create a group or join one with an invite code to collaborate.</span>
              </div>
            )}

            {local.groups.length > 0 && (
              <div className="legacy-dashboard-groups">
                <div><strong>Older groups saved on this device</strong><span>These browser-only groups aren’t connected to shared rooms.</span></div>
                {local.groups.slice(0, 3).map((group) => (
                  <div className="legacy-dashboard-group-row" key={group.id}>
                    <span className="group-monogram">{group.name.slice(0, 2).toUpperCase()}</span>
                    <span>{group.name}</span>
                    <small>{group.code || "Personal archive"}</small>
                  </div>
                ))}
              </div>
            )}

            <Link className="panel-footer-action" href="/groups">
              <Plus size={15} /> Create or join a group
            </Link>
          </article>

          <article className="panel">
            <div className="panel-heading">
              <div>
                <h2>Academic intelligence summary</h2>
                <p className="panel-description">
                  Private overview of your academic standing and semester trend.
                </p>
              </div>
              <Link className="subtle-button" href="/academic">
                Open workspace <ArrowRight size={14} />
              </Link>
            </div>

            {hasAcademicRecord ? (
              <div className="academic-dashboard-summary">
                <div className="academic-dashboard-metrics">
                  <div>
                    <span>Current CGPA</span>
                    <strong>{displayCgpa === null ? "—" : `${displayCgpa.toFixed(2)}${props.verifiedCgpa !== null ? "" : ` / ${settings.scaleMax.toFixed(settings.scaleMax % 1 ? 1 : 0)}`}`}</strong>
                    <small>{props.verifiedCgpa !== null ? "Verified Supabase record" : "Estimate from this browser"}</small>
                  </div>
                  <div>
                    <span>Included credits</span>
                    <strong>{displayCredits}</strong>
                  </div>
                  <div>
                    <span>Latest term GPA</span>
                    <strong>{academicReport.terms.at(-1)?.termGpa?.toFixed(2) ?? "—"}</strong>
                    <small>{academicReport.terms.at(-1)?.term ?? "No local term entered"}</small>
                  </div>
                  <div>
                    <span>Performance direction</span>
                    <strong className="direction-badge">
                      {academicReport.terms.length < 2 ? "Trend unavailable" : academicReport.direction === "improving" ? <><TrendingUp size={15}/> Improving</> : academicReport.direction === "declining" ? <><TrendingDown size={15}/> Declining</> : "Steady"}
                    </strong>
                  </div>
                </div>
                <p className="academic-dashboard-note">
                  {academicReport.recommendations[0]?.title
                    ? `Local study suggestion: ${academicReport.recommendations[0].title}.`
                    : props.verifiedCgpa !== null ? "Your verified CGPA is shown above. Add course details in Academic Intelligence to see term trends and study suggestions." : "Add a second completed term to compare performance over time."}
                </p>
              </div>
            ) : (
              <div className="academic-callout-row">
                <p>
                  No course results recorded yet. Upload a transcript or add grades manually to see
                  your GPA, semester trends, and target simulations.
                </p>
                <Link className="button button-secondary" href="/academic">
                  Add results
                </Link>
              </div>
            )}
          </article>

          <article className="panel">
            <div className="panel-heading">
              <h2>Learning progress</h2>
              <Link className="subtle-button" href="/flashcards">
                Study tools <ArrowRight size={14} />
              </Link>
            </div>
            <div className="learning-progress-row">
              <div>
                <strong>{local.decks.length}</strong>
                <span>Flashcard {local.decks.length === 1 ? "deck" : "decks"}</span>
              </div>
              <div>
                <strong>{local.quizzes.length}</strong>
                <span>Practice {local.quizzes.length === 1 ? "quiz" : "quizzes"}</span>
              </div>
              <div>
                <strong>{local.resources.length}</strong>
                <span>Saved {local.resources.length === 1 ? "resource" : "resources"}</span>
              </div>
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

            {combinedTasks.length ? (
              <div className="task-list">
                {combinedTasks.map((task) => (
                  <div className="task-row" key={task.id}>
                    <span className="task-check" />
                    <div>
                      <strong>{task.title}</strong>
                      <span>Due {shortDate(task.dueAt)}</span>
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

            {props.activities.length ? (
              <div className="activity-list">
                {props.activities.map((activity) => (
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
