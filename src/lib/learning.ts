import type { TextbookChapter } from "./textbook";

/** Learning-science layer: spaced repetition, confidence calibration,
 * interleaving, textbook recall checkpoints, assistant study modes. */

export type Confidence = "guessing" | "fairly-sure" | "certain";
export const CONFIDENCE_OPTIONS: { value: Confidence; label: string }[] = [
  { value: "guessing", label: "Guessing" },
  { value: "fairly-sure", label: "Fairly sure" },
  { value: "certain", label: "Certain" },
];

export type SrsRating = "again" | "hard" | "good" | "easy";
export type SrsState = {
  intervalDays: number;
  nextReviewAt: string;
  ease: number;
  reps: number;
  lapses: number;
};

export const DEFAULT_EASE = 2.5;
const clampEase = (ease: number) => Math.min(2.8, Math.max(1.3, Math.round(ease * 100) / 100));

/** Graceful migration: older cards may have no review, or interval-only review. */
export function migrateSrsState(
  review: { intervalDays?: number; nextReviewAt?: string; ease?: number; reps?: number; lapses?: number; history?: unknown[] } | undefined,
  now = new Date()
): SrsState {
  return {
    intervalDays: review?.intervalDays ?? 0,
    nextReviewAt: review?.nextReviewAt ?? now.toISOString(),
    ease: clampEase(review?.ease ?? DEFAULT_EASE),
    reps: review?.reps ?? (review?.history?.length ? review.history.length : 0),
    lapses: review?.lapses ?? 0,
  };
}

/** SM-2-lite: Again relearns in 10 minutes; intervals grow by ease. */
export function scheduleCard(state: SrsState, rating: SrsRating, now = new Date()): SrsState {
  const prev = state.intervalDays;
  let intervalDays: number;
  let ease = state.ease;
  let reps = state.reps + 1;
  let lapses = state.lapses;
  if (rating === "again") {
    intervalDays = 0; reps = 0; lapses += 1; ease = clampEase(ease - 0.2);
  } else if (rating === "hard") {
    intervalDays = Math.max(1, Math.round((prev || 1) * 1.2)); ease = clampEase(ease - 0.15);
  } else if (rating === "good") {
    intervalDays = prev === 0 ? 1 : prev === 1 ? 6 : Math.max(2, Math.round(prev * ease));
  } else {
    intervalDays = prev === 0 ? 4 : Math.max(4, Math.round(prev * ease * 1.3)); ease = clampEase(ease + 0.15);
  }
  intervalDays = Math.min(intervalDays, 365);
  const delayMs = rating === "again" ? 10 * 60_000 : intervalDays * 24 * 60 * 60_000;
  return { intervalDays, ease, reps, lapses, nextReviewAt: new Date(now.getTime() + delayMs).toISOString() };
}

export function intervalLabel(state: SrsState, rating: SrsRating): string {
  const next = scheduleCard(state, rating);
  if (rating === "again") return "10 min";
  if (next.intervalDays === 1) return "1 day";
  if (next.intervalDays < 30) return `${next.intervalDays} days`;
  if (next.intervalDays < 365) return `${Math.round(next.intervalDays / 30)} mo`;
  return `${(next.intervalDays / 365).toFixed(1)} yr`;
}

export function isCardDue(review: { nextReviewAt?: string } | undefined, now = Date.now()): boolean {
  if (!review?.nextReviewAt) return true;
  const t = new Date(review.nextReviewAt).getTime();
  return Number.isNaN(t) || t <= now;
}

/** Due cards first, most overdue first; new cards after overdue reviews. */
export function dueQueue<T extends { review?: { nextReviewAt?: string; history?: unknown[] } }>(cards: T[], now = Date.now()): T[] {
  return cards
    .filter((card) => isCardDue(card.review, now))
    .sort((a, b) => {
      const aNew = !a.review?.history?.length;
      const bNew = !b.review?.history?.length;
      if (aNew !== bNew) return aNew ? 1 : -1;
      return new Date(a.review?.nextReviewAt ?? 0).getTime() - new Date(b.review?.nextReviewAt ?? 0).getTime();
    });
}

export type CalibrationEntry = { confidence: Confidence; correct: boolean };
/** One answered question/card, for Eddy's mastery learning (Stage 5). */
export type StudyOutcome = { topic: string; course?: string; correct: boolean };

const TOPIC_STOPWORDS = new Set([
  "what", "which", "when", "where", "why", "how", "explain", "define", "describe",
  "discuss", "state", "list", "give", "name", "the", "a", "an", "is", "are", "was",
  "were", "does", "do", "did", "in", "on", "of", "to", "for", "and", "or", "with",
  "between", "following", "example", "examples", "true", "false", "best", "most",
  "least", "correct", "answer", "question", "scenario", "consider", "suppose",
]);

/**
 * Topic-level outcome label (Stage 4): an explicit topic stored on
 * the question/card wins; otherwise derive a short subtopic from
 * the prompt/front (first content words) instead of collapsing a
 * whole deck/quiz title into one mastery row. The deck/quiz title
 * is only the fallback when the prompt carries no content words.
 */
export function outcomeTopic(input: {
  topic?: string; prompt?: string; fallbackTitle: string;
}): string {
  const explicit = input.topic?.trim();
  if (explicit) return explicit.slice(0, 160);
  const words = (input.prompt ?? "").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}-]*/gu) ?? [];
  const content = words.filter((w) => w.length >= 3 && !TOPIC_STOPWORDS.has(w));
  if (content.length) {
    const label = content.slice(0, 4).join(" ");
    return label.charAt(0).toUpperCase() + label.slice(1);
  }
  return input.fallbackTitle.trim().slice(0, 160) || "General study";
}
export function calibrationStats(entries: CalibrationEntry[]) {
  const byConfidence = CONFIDENCE_OPTIONS.map(({ value, label }) => {
    const subset = entries.filter((e) => e.confidence === value);
    const correct = subset.filter((e) => e.correct).length;
    return { value, label, total: subset.length, correct, accuracy: subset.length ? Math.round((correct / subset.length) * 100) : null };
  });
  return {
    total: entries.length,
    certainWrong: entries.filter((e) => e.confidence === "certain" && !e.correct).length,
    guessingRight: entries.filter((e) => e.confidence === "guessing" && e.correct).length,
    byConfidence,
  };
}
export function calibrationMessage(entries: CalibrationEntry[]): string | null {
  const stats = calibrationStats(entries);
  if (!stats.total) return null;
  if (stats.certainWrong > 0)
    return `${stats.certainWrong} answer${stats.certainWrong === 1 ? " was" : "s were"} marked Certain but wrong — those are your highest-value reviews. Certainty is not the same as knowing.`;
  if (stats.guessingRight > 0)
    return `You knew more than you thought: ${stats.guessingRight} guess${stats.guessingRight === 1 ? "" : "es"} turned out right. Trust the retrieval, then verify.`;
  const wrong = entries.filter((e) => !e.correct).length;
  if (wrong > 0) return `${wrong} answer${wrong === 1 ? " was" : "s were"} wrong without full certainty — review those, then re-rate your confidence honestly next time.`;
  return "Well calibrated — your confidence matched your answers.";
}

/** Interleaving: round-robin across groups so topics mix instead of blocking. */
export function interleave<T>(groups: T[][], limit = 20): T[] {
  const queues = groups.filter((g) => g.length).map((g) => [...g]);
  const out: T[] = [];
  while (out.length < limit && queues.some((q) => q.length)) {
    for (const queue of queues) {
      const item = queue.shift();
      if (item !== undefined) out.push(item);
      if (out.length >= limit) break;
    }
  }
  return out;
}

export type RecallCheckpoint = { sectionIndex: number; prompt: string; answer: string };
/** One active-recall checkpoint per section: review question if available,
 * else a key term to define from memory. Answer stays hidden until tapped. */
export function textbookCheckpoints(chapter: TextbookChapter): RecallCheckpoint[] {
  return chapter.sections.map((section, index) => {
    const term = chapter.keyTerms[index]; // unique per section, never repeated
    if (term) return { sectionIndex: index, prompt: `From “${section.heading}”, define “${term.term}” from memory, in your own words.`, answer: `${term.term}: ${term.definition}` };
    return { sectionIndex: index, prompt: `Summarise “${section.heading}” from memory in two sentences.`, answer: "Compare with the section above — name one thing you missed before moving on." };
  });
}

export type AssistantStudyMode = "normal" | "try-first" | "explain-back";
export function parseAssistantStudyMode(value: unknown): AssistantStudyMode {
  return value === "try-first" || value === "explain-back" ? value : "normal";
}
export function assistantModeInstruction(mode: AssistantStudyMode): string {
  if (mode === "try-first")
    return "TRY-FIRST MODE: The student's latest message contains their own attempt before your help. Do not simply give the answer. First acknowledge what their attempt gets right, then name the specific gaps or errors, then give the correct explanation, and end with one short follow-up question that checks the gap. If no attempt is present, ask them to attempt first and give only a hint.";
  if (mode === "explain-back")
    return "EXPLAIN-IT-BACK MODE: The student is explaining a concept in their own words to test their understanding. Grade the explanation kindly and precisely: what is correct, what is missing, any misconception (name it plainly), then one follow-up question that probes the weakest part. Do not re-teach the whole topic unless a core idea is wrong.";
  return "";
}
