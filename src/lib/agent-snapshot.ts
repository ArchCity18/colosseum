import { z } from "zod";
import type { WorkspaceData } from "./local-workspace";

/**
 * Eddy workspace snapshot: build (client), validate/sanitise
 * (server), and disclose truncation (Stage 5 split from agent.ts —
 * the harness hotspot shrinks, behaviour unchanged; agent.ts
 * re-exports these names so existing imports keep working).
 */

const snapshotSchema = z.object({
  ownerId: z.string().min(1).max(128),
  courses: z.array(z.object({ name: z.string().max(200), code: z.string().max(60) })).max(100),
  documents: z.array(z.object({
    path: z.string().min(1).max(512), course: z.string().max(200),
    displayName: z.string().max(200), markdown: z.string().max(24_000),
  })).max(24),
  decks: z.array(z.object({
    id: z.string().max(120), title: z.string().max(200), course: z.string().max(200),
    cards: z.array(z.object({
      front: z.string().max(500), due: z.boolean(),
      lapses: z.number().int().min(0).max(10_000), reps: z.number().int().min(0).max(100_000),
    })).max(500),
  })).max(100),
  quizzes: z.array(z.object({
    id: z.string().max(120), title: z.string().max(200), course: z.string().max(200),
    questionCount: z.number().int().min(0).max(1_000),
  })).max(100),
  textbooks: z.array(z.object({
    id: z.string().max(120), title: z.string().max(200), course: z.string().max(200),
  })).max(100),
  tasks: z.array(z.object({
    title: z.string().max(300), course: z.string().max(200),
    dueAt: z.string().max(60), completed: z.boolean(),
  })).max(300),
  confidence: z.object({
    certainWrong: z.number().int().min(0), total: z.number().int().min(0),
  }),
  /** What the caps left out (Stage 4): disclosed to the model and
   *  the student, never silently under-reported. */
  truncation: z.object({
    documentsTotal: z.number().int().min(0), documentsIncluded: z.number().int().min(0),
    decksTotal: z.number().int().min(0), decksIncluded: z.number().int().min(0),
    cardsTotal: z.number().int().min(0), cardsIncluded: z.number().int().min(0),
    tasksTotal: z.number().int().min(0), tasksIncluded: z.number().int().min(0),
    markdownTruncated: z.boolean(),
    fieldsTruncated: z.number().int().min(0),
  }).optional(),
});
export type AgentSnapshot = z.infer<typeof snapshotSchema>;

const SNAPSHOT_CAPS = {
  courses: 100, documents: 24, decks: 100, cardsPerDeck: 500,
  quizzes: 100, textbooks: 100, tasks: 300, markdownPerDoc: 24_000,
  markdownTotal: 160_000,
} as const;

const clampStr = (value: unknown, max: number): string =>
  typeof value === "string" ? value.slice(0, max) : "";
const clampInt = (value: unknown, max: number): number =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(0, Math.floor(value))) : 0;
const asArray = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter((v): v is Record<string, unknown> => Boolean(v) && typeof v === "object")
    : [];

/**
 * Validate + sanitise a client snapshot (Stage 4): one over-long
 * title truncates that field instead of rejecting the whole run
 * with a 400. Only a missing owner or a non-object payload fails.
 * Truncation is counted and disclosed in the snapshot itself.
 */
export function parseAgentSnapshot(value: unknown): AgentSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const ownerId = clampStr(raw.ownerId, 128);
  if (!ownerId) return null;
  let fieldsTruncated = 0;
  const field = (v: unknown, max: number): string => {
    if (typeof v === "string" && v.length > max) fieldsTruncated += 1;
    return clampStr(v, max);
  };
  const rawDocs = asArray(raw.documents);
  let budget = SNAPSHOT_CAPS.markdownTotal;
  let markdownTruncated = false;
  const documents = rawDocs.slice(0, SNAPSHOT_CAPS.documents).flatMap((d) => {
    const path = clampStr(d.path, 512);
    if (!path || (typeof d.path === "string" && d.path.length > 512)) return [];
    const full = typeof d.markdown === "string" ? d.markdown : "";
    const markdown = full.slice(0, Math.min(SNAPSHOT_CAPS.markdownPerDoc, Math.max(0, budget)));
    if (markdown.length < full.length) markdownTruncated = true;
    budget -= markdown.length;
    return [{
      path, course: field(d.course, 200),
      displayName: field(d.displayName, 200) || path.split("/").pop() || path,
      markdown,
    }];
  });
  const rawDecks = asArray(raw.decks);
  let cardsTotal = 0;
  let cardsIncluded = 0;
  const decks = rawDecks.slice(0, SNAPSHOT_CAPS.decks).map((deck) => {
    const cards = asArray(deck.cards);
    cardsTotal += cards.length;
    const kept = cards.slice(0, SNAPSHOT_CAPS.cardsPerDeck).map((card) => ({
      front: field(card.front, 500), due: card.due === true,
      lapses: clampInt(card.lapses, 10_000), reps: clampInt(card.reps, 100_000),
    }));
    cardsIncluded += kept.length;
    return {
      id: field(deck.id, 120), title: field(deck.title, 200),
      course: field(deck.course, 200), cards: kept,
    };
  });
  const rawTasks = asArray(raw.tasks);
  const tasks = rawTasks.slice(0, SNAPSHOT_CAPS.tasks).map((t) => ({
    title: field(t.title, 300), course: field(t.course, 200),
    dueAt: field(t.dueAt, 60), completed: t.completed === true,
  }));
  const confidenceRaw = (raw.confidence && typeof raw.confidence === "object")
    ? raw.confidence as Record<string, unknown> : {};
  const snapshot: AgentSnapshot = {
    ownerId,
    courses: asArray(raw.courses).slice(0, SNAPSHOT_CAPS.courses)
      .map((c) => ({ name: field(c.name, 200), code: field(c.code, 60) })),
    documents, decks,
    quizzes: asArray(raw.quizzes).slice(0, SNAPSHOT_CAPS.quizzes).map((q) => ({
      id: field(q.id, 120), title: field(q.title, 200), course: field(q.course, 200),
      questionCount: clampInt(q.questionCount, 1_000),
    })),
    textbooks: asArray(raw.textbooks).slice(0, SNAPSHOT_CAPS.textbooks).map((t) => ({
      id: field(t.id, 120), title: field(t.title, 200), course: field(t.course, 200),
    })),
    tasks,
    confidence: {
      certainWrong: clampInt(confidenceRaw.certainWrong, 100_000),
      total: clampInt(confidenceRaw.total, 100_000),
    },
    truncation: {
      documentsTotal: rawDocs.length, documentsIncluded: documents.length,
      decksTotal: rawDecks.length, decksIncluded: decks.length,
      cardsTotal, cardsIncluded,
      tasksTotal: rawTasks.length, tasksIncluded: tasks.length,
      markdownTruncated, fieldsTruncated,
    },
  };
  const parsed = snapshotSchema.safeParse(snapshot);
  return parsed.success ? parsed.data : null;
}

/** Human/model-readable disclosure when snapshot caps left data out. */
export function snapshotTruncationNote(snapshot: AgentSnapshot): string | null {
  const t = snapshot.truncation;
  if (!t) return null;
  const parts: string[] = [];
  if (t.documentsIncluded < t.documentsTotal) {
    parts.push(`${t.documentsIncluded} of ${t.documentsTotal} documents`);
  }
  if (t.decksIncluded < t.decksTotal) parts.push(`${t.decksIncluded} of ${t.decksTotal} decks`);
  if (t.cardsIncluded < t.cardsTotal) parts.push(`${t.cardsIncluded} of ${t.cardsTotal} flashcards`);
  if (t.tasksIncluded < t.tasksTotal) parts.push(`${t.tasksIncluded} of ${t.tasksTotal} planner tasks`);
  if (t.markdownTruncated) parts.push("some document text was shortened");
  if (t.fieldsTruncated > 0) parts.push(`${t.fieldsTruncated} long title(s)/field(s) were shortened`);
  return parts.length
    ? `Eddy could only see part of this workspace in one run: ${parts.join(", ")}. Conclusions cover what was included.`
    : null;
}

/** Client-side: build the capped snapshot from the student's workspace. */
export function buildAgentSnapshot(workspace: WorkspaceData, ownerId: string): AgentSnapshot {
  const now = Date.now();
  let budget = SNAPSHOT_CAPS.markdownTotal;
  let fieldsTruncated = 0;
  const field = (value: string, max: number): string => {
    if (value.length > max) fieldsTruncated += 1;
    return value.slice(0, max);
  };
  const allDocs = (workspace.documentMeta ?? []).filter((d) => d.markdown?.markdown);
  let markdownTruncated = false;
  const documents = allDocs
    .filter((d) => d.path.length <= 512)
    .slice(0, SNAPSHOT_CAPS.documents)
    .map((d) => {
      const full = d.markdown?.markdown ?? "";
      const markdown = full.slice(0, Math.min(SNAPSHOT_CAPS.markdownPerDoc, Math.max(0, budget)));
      if (markdown.length < full.length) markdownTruncated = true;
      budget -= markdown.length;
      return {
        path: d.path, course: field(d.course, 200),
        displayName: field(d.displayName ?? d.path.split("/").pop() ?? d.path, 200), markdown,
      };
    })
    .filter((d) => d.markdown.length > 0);
  const log = workspace.confidenceLog ?? [];
  let cardsTotal = 0;
  let cardsIncluded = 0;
  const decks = workspace.decks.slice(0, SNAPSHOT_CAPS.decks).map((deck) => {
    cardsTotal += deck.cards.length;
    // Due + lapse-heavy cards first, so the cap keeps the evidence
    // that matters instead of an arbitrary first 500.
    const ranked = [...deck.cards].sort((a, b) => {
      const aDue = !a.review?.nextReviewAt || Date.parse(a.review.nextReviewAt) <= now;
      const bDue = !b.review?.nextReviewAt || Date.parse(b.review.nextReviewAt) <= now;
      if (aDue !== bDue) return aDue ? -1 : 1;
      return (b.review?.lapses ?? 0) - (a.review?.lapses ?? 0);
    });
    const cards = ranked.slice(0, SNAPSHOT_CAPS.cardsPerDeck).map((card) => ({
      front: field(card.front, 500),
      due: !card.review?.nextReviewAt || Date.parse(card.review.nextReviewAt) <= now,
      lapses: card.review?.lapses ?? 0, reps: card.review?.reps ?? 0,
    }));
    cardsIncluded += cards.length;
    return { id: field(deck.id, 120), title: field(deck.title, 200), course: field(deck.course, 200), cards };
  });
  // Open tasks first (soonest due), so dedupe/pacing see real load.
  const rankedTasks = [...workspace.tasks].sort((a, b) => {
    if (a.completed !== b.completed) return a.completed ? 1 : -1;
    return (Date.parse(a.dueAt) || Infinity) - (Date.parse(b.dueAt) || Infinity);
  });
  const tasks = rankedTasks.slice(0, SNAPSHOT_CAPS.tasks).map((t) => ({
    title: field(t.title, 300), course: field(t.course, 200),
    dueAt: field(t.dueAt, 60), completed: t.completed,
  }));
  return {
    ownerId,
    courses: workspace.courses.slice(0, SNAPSHOT_CAPS.courses)
      .map((c) => ({ name: field(c.name, 200), code: field(c.code, 60) })),
    documents,
    decks,
    quizzes: workspace.quizzes.slice(0, SNAPSHOT_CAPS.quizzes).map((q) => ({
      id: field(q.id, 120), title: field(q.title, 200), course: field(q.course, 200),
      questionCount: q.questions.length,
    })),
    textbooks: workspace.textbooks.slice(0, SNAPSHOT_CAPS.textbooks)
      .map((t) => ({ id: field(t.id, 120), title: field(t.title, 200), course: field(t.course, 200) })),
    tasks,
    confidence: {
      certainWrong: log.filter((e) => e.confidence === "certain" && !e.correct).length,
      total: log.length,
    },
    truncation: {
      documentsTotal: allDocs.length, documentsIncluded: documents.length,
      decksTotal: workspace.decks.length, decksIncluded: decks.length,
      cardsTotal, cardsIncluded,
      tasksTotal: workspace.tasks.length, tasksIncluded: tasks.length,
      markdownTruncated, fieldsTruncated,
    },
  };
}
