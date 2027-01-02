"use client";

import Link from "next/link";
import { countLabel } from "@/lib/plural";
import { useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  BookOpen,
  BookOpenText,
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
type ServerActivity = { id: string; body: string; created_at: string; study_groups: { name: string } | null };

type DashboardProps = {
  greeting: string;
  dateText: string;
  groups: ServerGroup[];
  activities: ServerActivity[];
  accountCgpa: number | null;
  accountCredits: number;
  dataError: boolean;
};

// Hick's law: four recognisable starting points, not eight competing
// ones. Everything else stays one tap away in navigation.
const quickActions = [
  { label: "Upload a document", href: "/textbook", icon: Upload },
  { label: "Review flashcards", href: "/flashcards", icon: Layers3 },
  { label: "Start a quiz", href: "/quizzes", icon: BookOpen },
  { label: "Ask the assistant", href: "/assistant", icon: Sparkles },
];

function shortDate(value: string | null) {
  return value
    ? new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(new Date(value))
    : "No due date";
}

export function DashboardOverview(props: DashboardProps) {
  const [local, setLocal] = useState<WorkspaceData>({
    chats: [],
    groups: [],
    tasks: [],
    courses: [],
    resources: [],
    decks: [],
    quizzes: [],
    results: [],
    textbooks: [],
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

  const totalCourses = local.courses.length;
  const displayCgpa = props.accountCgpa ?? academicReport.cgpa;
  const cgpaLabel =
    props.accountCgpa !== null
      ? "account record"
      : academicReport.cgpa !== null
        ? academicReport.verifiedCount > 0
          ? "saved record"
          : "draft record"
        : "no results yet";

  const openLocalTasks = local.tasks.filter((t) => !t.completed);
  const combinedTasks = openLocalTasks
    .map((t) => ({ id: t.id, title: t.title, dueAt: t.dueAt || null }))
    .sort((a, b) => (a.dueAt ? new Date(a.dueAt).getTime() : Infinity) - (b.dueAt ? new Date(b.dueAt).getTime() : Infinity))
    .slice(0, 5);

  const displayCredits = props.accountCgpa !== null ? props.accountCredits : academicReport.totalCredits;
  const hasAcademicRecord = props.accountCgpa !== null || local.results.length > 0;

  const dueCards = local.decks.reduce(
    (total, deck) =>
      total +
      deck.cards.filter(
        (card) => !card.review?.nextReviewAt || new Date(card.review.nextReviewAt).getTime() <= Date.now()
      ).length,
    0
  );
  const totalReviews = local.decks.reduce(
    (total, deck) => total + deck.cards.reduce((sum, card) => sum + (card.review?.history.length ?? 0), 0),
    0
  );
  const totalCards = local.decks.reduce((total, deck) => total + deck.cards.length, 0);
  const totalQuestions = local.quizzes.reduce((total, quiz) => total + quiz.questions.length, 0);
  const hasStudyTools = local.decks.length + local.quizzes.length + local.resources.length + (local.textbooks?.length ?? 0) > 0;
  const reviewPercent = totalCards > 0 ? Math.round(((totalCards - dueCards) / totalCards) * 100) : 0;
  const learningProgressValue =
    local.decks.length + local.quizzes.length > 0 ? `${local.decks.length + local.quizzes.length}` : "—";
  const learningProgressContext =
    local.decks.length + local.quizzes.length > 0 ? "study sets" : "no study sets yet";
  // One obvious next step (choice architecture): due reviews first,
  // then the nearest task, then starting a first study set.
  const primaryAction = dueCards > 0
    ? { label: `Review ${dueCards} due card${dueCards === 1 ? "" : "s"}`, href: "/flashcards" }
    : combinedTasks.length > 0
      ? { label: "Open study planner", href: "/planner" }
      : { label: "Upload a document", href: "/textbook" };

  return (
    <>
      <header className="dashboard-header">
        <div>
          <p className="panel-kicker">{settings.currentSemester} · {props.dateText}</p>
          <h1>{props.greeting}</h1>
          <p className="dashboard-date">
            {dueCards > 0
              ? `${dueCards} flashcard${dueCards === 1 ? "" : "s"} due for review — a few minutes now beats cramming later.`
              : "Your arena for today: groups, practice, and progress in one place."}
          </p>
        </div>
        <div className="dashboard-actions">
          <Link className="button button-secondary" href="/academic">
            Academic intelligence
          </Link>
          <Link className="button button-primary" href={primaryAction.href}>
            {primaryAction.label} <ArrowRight size={15} />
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

      <section className="stat-grid" aria-label="Where you stand">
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
            <span>Synced to your account</span>
            <span className="inline-arrow">
              <ArrowRight size={14} />
            </span>
          </div>
        </Link>

        <Link className="stat-card" href="/flashcards">
          <div className="stat-label">
            <span>Cards due</span>
            <Clock3 size={15} />
          </div>
          <div className="stat-value">
            {dueCards}
            <span className="stat-context">{dueCards === 1 ? "card" : "cards"}</span>
          </div>
          <div className="stat-foot">
            <span>{countLabel(totalReviews, "review")} completed</span>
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

        <Link className="stat-card gpa-card-link" href="/academic">
          <div className="stat-label">
            <span>Academic record</span>
            <ChartNoAxesCombined size={15} />
          </div>
          <div className="stat-value">
            {displayCgpa !== null ? displayCgpa.toFixed(2) : "—"}
            <span className="stat-context">{cgpaLabel}</span>
          </div>
          <div className="stat-foot">
            <span>{props.accountCgpa !== null ? "Saved to your account" : academicReport.cgpa !== null ? "Synced to your account" : "Add grades to begin"}</span>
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
                <div><strong>Older local groups</strong><span>These groups sync with your workspace but aren’t connected to shared rooms.</span></div>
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
                    <strong>{displayCgpa === null ? "—" : `${displayCgpa.toFixed(2)}${props.accountCgpa !== null ? "" : ` / ${settings.scaleMax.toFixed(settings.scaleMax % 1 ? 1 : 0)}`}`}</strong>
                    <small>{props.accountCgpa !== null ? "Saved to your private account" : "Estimate from your synced workspace"}</small>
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
                    : props.accountCgpa !== null ? "Your account CGPA is shown above. Open Academic Intelligence to see term trends and study suggestions." : "Add a second completed term to compare performance over time."}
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

          <article className="panel learning-panel">
            <div className="panel-heading">
              <div>
                <h2>Learning progress</h2>
                <p className="panel-subtitle">
                  {hasStudyTools
                    ? dueCards > 0
                      ? `${dueCards} card${dueCards === 1 ? "" : "s"} due for review today.`
                      : "All caught up — nothing due right now."
                    : "Your study tools will live here."}
                </p>
              </div>
              <Link className="subtle-button" href="/flashcards">
                Study tools <ArrowRight size={14} />
              </Link>
            </div>

            {hasStudyTools ? (
              <>
                <div className="learning-tiles">
                  <Link className="learning-tile" href="/flashcards">
                    <span className="learning-tile-icon"><Layers3 size={17} /></span>
                    <strong>{local.decks.length}</strong>
                    <span>Flashcard {local.decks.length === 1 ? "deck" : "decks"}</span>
                    <small>{totalCards} card{totalCards === 1 ? "" : "s"} · {dueCards} due</small>
                  </Link>
                  <Link className="learning-tile" href="/quizzes">
                    <span className="learning-tile-icon"><BookOpen size={17} /></span>
                    <strong>{local.quizzes.length}</strong>
                    <span>Practice {local.quizzes.length === 1 ? "quiz" : "quizzes"}</span>
                    <small>{totalQuestions} question{totalQuestions === 1 ? "" : "s"} ready</small>
                  </Link>
                  <Link className="learning-tile" href="/textbook">
                    <span className="learning-tile-icon"><BookOpenText size={17} /></span>
                    <strong>{local.textbooks?.length ?? 0}</strong>
                    <span>Textbook {(local.textbooks?.length ?? 0) === 1 ? "chapter" : "chapters"}</span>
                    <small>Drop a PDF, PPTX or XLSX, get a chapter</small>
                  </Link>
                  <Link className="learning-tile" href="/resources">
                    <span className="learning-tile-icon"><Upload size={17} /></span>
                    <strong>{local.resources.length}</strong>
                    <span>Saved {local.resources.length === 1 ? "resource" : "resources"}</span>
                    <small>Starter library included</small>
                  </Link>
                </div>
                {totalCards > 0 && (
                  <div className="learning-review">
                    <div className="learning-review-head">
                      <span>Review coverage</span>
                      <strong>{reviewPercent}%</strong>
                    </div>
                    <div
                      className="learning-review-bar"
                      role="progressbar"
                      aria-valuenow={reviewPercent}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label="Flashcards not due for review"
                    >
                      <span style={{ width: `${reviewPercent}%` }} />
                    </div>
                    <small>
                      {countLabel(totalReviews, "review")} completed so far
                      {dueCards > 0 ? ` · ${dueCards} waiting` : " · nicely done"}
                    </small>
                  </div>
                )}
              </>
            ) : (
              <div className="learning-empty">
                <span className="learning-empty-icon"><Sparkles size={20} /></span>
                <strong>Start your first study set</strong>
                <p>
                  Turn a textbook chapter into flashcards and a quiz, or begin with the free
                  sample deck and starter library.
                </p>
                <div className="learning-empty-actions">
                  <Link className="button button-primary" href="/flashcards">
                    <Upload size={14} /> Upload a document
                  </Link>
                  <Link className="button button-secondary" href="/resources">
                    Browse starter library
                  </Link>
                </div>
              </div>
            )}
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
                      <span>{task.dueAt ? (`Due ${shortDate(task.dueAt)}`) : "No due date"}</span>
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
