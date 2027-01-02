import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildAgentSnapshot, buildExamPlanTasks, councilTopicRefusal, evidenceConfidence,
  examEscalation, matchCourseName, parseAgentSnapshot, runAgentHarness,
  snapshotTruncationNote, validateAnswerCitations, validateExamDate,
  type AgentModel, type AgentSnapshot,
} from "./agent";
import {
  EMPTY_AGENT_MEMORY, applyApprovedMemoryProposal, effectivePacing,
  memoryPromptSummary, pacedTasksPerDay, parseAgentMemory, recordFeedback,
  recordGap, recordOutcomes, recordPlanAdherence, recordTaskCompletion,
  topicEvidence, upcomingExams, weakestTopics, type AgentMemory,
} from "./agent-memory";
import { excerptAround, retrieveChunks } from "./agent-rag";
import { outcomeTopic } from "./learning";
import { emptyWorkspace } from "./local-workspace";

/**
 * Stage 4 brain-quality evals (Eddy audit 2027-01-01): adversarial
 * cases for exam dates, course matching, dedupe, mastery evidence,
 * pacing decay/contamination, dead signals, snapshot truncation,
 * retrieval/citations/confidence, council guard and timeout cancel.
 * Scripted fake model, no network — proves the harness, not Gemini.
 */

const now = new Date("2027-01-02T10:00:00.000Z");
const snapshot: AgentSnapshot = {
  ownerId: "user-1",
  courses: [
    { name: "Database Management Systems", code: "IT301" },
    { name: "Data Structures", code: "IT302" },
    { name: "Networks", code: "IT303" },
  ],
  documents: [{
    path: "user-1/dbms.pdf", course: "Database Management Systems", displayName: "DBMS slides",
    markdown: [
      "# Triggers",
      "A trigger fires automatically on insert update or delete and enforces integrity rules inside the database engine.",
      "",
      "# Code",
      "```sql",
      "CREATE TRIGGER audit_log",
      "  AFTER INSERT ON orders",
      "  FOR EACH ROW EXECUTE FUNCTION log_change();",
      "```",
      "x".repeat(3_000),
      "Normalisation removes redundancy through functional dependencies and normal forms.",
    ].join("\n"),
  }],
  decks: [{ id: "d1", title: "DBMS deck", course: "Database Management Systems", cards: [
    { front: "What is a database trigger?", due: true, lapses: 3, reps: 5 },
  ] }],
  quizzes: [], textbooks: [], tasks: [],
  confidence: { certainWrong: 0, total: 0 },
};
const consent: AgentMemory = { ...EMPTY_AGENT_MEMORY, consent: true };
const scripted = (turns: Awaited<ReturnType<AgentModel>>[]): AgentModel => {
  let index = 0;
  return async () => turns[Math.min(index++, turns.length - 1)];
};

test("brain: past/impossible/far exam dates refused and escalated, never planned", async () => {
  assert.equal(validateExamDate("2027-02-31", now).ok, false);
  assert.equal(validateExamDate("2026-12-31", now).ok, false);
  assert.equal(validateExamDate("2031-01-01", now).ok, false);
  assert.equal(validateExamDate("2027-01-02", now).ok, true);
  assert.deepEqual(buildExamPlanTasks(snapshot, consent, "Database Management Systems", "2026-12-01", now), []);
  assert.deepEqual(buildExamPlanTasks(snapshot, consent, "Database Management Systems", "2027-02-31", now), []);
  const escalation = examEscalation(
    "Prepare me for my Database Management Systems exam on 2026-12-01", snapshot, consent, now);
  assert.match(escalation?.evidence ?? "", /in the past/);
  let modelRan = false;
  const outcome = await runAgentHarness({
    model: async () => { modelRan = true; return { text: "x".repeat(60) }; },
    snapshot, memory: consent,
    goal: "Prepare me for my Database Management Systems exam on 2027-02-31",
    budgetAssistantCredits: 5, now,
  });
  assert.equal(outcome.status, "escalated");
  assert.equal(modelRan, false);
  assert.equal(outcome.credits.baseAssistant, 0);
});

test("brain: course matching is exact/token, never substring; ambiguous escalates", () => {
  const candidates = snapshot.courses;
  assert.equal(matchCourseName("a", candidates), null);
  assert.equal(matchCourseName("base", candidates), null);
  assert.equal(matchCourseName("IT301", candidates), "Database Management Systems");
  assert.equal(matchCourseName("data structures", candidates), "Data Structures");
  assert.equal(matchCourseName("data", candidates), "Data Structures"); // whole token only
  assert.equal(matchCourseName("data", [
    { name: "Data Structures" }, { name: "Data Mining" },
  ]), null); // ambiguous token match escalates
  assert.equal(matchCourseName("networks", candidates), "Networks");
});

test("brain: exam plan dedupes against existing tasks and respects daily load", () => {
  const loaded: AgentSnapshot = { ...snapshot, tasks: [
    { title: "Revise database trigger", course: "Database Management Systems", dueAt: "2027-01-02T17:00:00.000Z", completed: false },
    { title: "Other work", course: "Networks", dueAt: "2027-01-02T17:00:00.000Z", completed: false },
    { title: "More work", course: "Networks", dueAt: "2027-01-02T17:00:00.000Z", completed: false },
  ] };
  const plan = buildExamPlanTasks(loaded, consent, "Database Management Systems", "2027-01-06", now);
  assert.ok(plan.length > 0);
  assert.ok(plan.every((t) => t.dueAt.endsWith("T17:00:00.000Z")));
  assert.ok(plan.every((t) => !t.dueAt.startsWith("2027-01-06"))); // not on exam day
  // Day 1 already at pace cap (3 open tasks) -> no new day-1 tasks.
  assert.equal(plan.filter((t) => t.dueAt.startsWith("2027-01-02")).length, 0);
  // Topic covered by the open task is not re-planned.
  assert.ok(plan.every((t) => !/database trigger/i.test(t.title)));
  const keys = plan.map((t) => `${t.course}|${t.title.toLowerCase()}`);
  assert.equal(new Set(keys).size, keys.length);
});

test("brain: one wrong answer is low-evidence ~40%, never precise 37.5%", () => {
  const memory = recordOutcomes(consent, [
    { topic: "Triggers", course: "DBMS", correct: false },
  ], now);
  const evidence = topicEvidence(memory.topics[0], now);
  assert.equal(evidence.confidence, "low-evidence");
  assert.equal(evidence.displayPct % 10, 0);
  assert.notEqual(evidence.displayPct, 37.5);
  assert.match(evidence.confidenceLabel, /low evidence/);
});

test("brain: mastery separates courses and proven weakness outranks thin/stale", () => {
  let memory = recordOutcomes(consent, [
    { topic: "Triggers", course: "DBMS", correct: false },
    { topic: "Triggers", course: "Networks", correct: true },
  ], now);
  assert.equal(memory.topics.length, 2);
  const provenWeak = {
    topic: "Normalisation", course: "DBMS", attempts: 20, correct: 6,
    mastery: 0.38, updatedAt: now.toISOString(),
  };
  const staleStrong = {
    topic: "Routing", course: "Networks", attempts: 20, correct: 20,
    mastery: 0.96, updatedAt: new Date(now.getTime() - 180 * 86_400_000).toISOString(),
  };
  memory = { ...memory, topics: [...memory.topics, provenWeak, staleStrong] };
  const ranked = weakestTopics(memory, now, 4);
  assert.equal(ranked[0].topic, "Normalisation");
  assert.notEqual(ranked[0].topic, "Routing");
  assert.equal(topicEvidence(staleStrong, now).stale, true);
});

test("brain: pacing decays, ignores lifetime contamination, reopening reverses", () => {
  const planned = recordPlanAdherence(consent,
    { planned: 10, completed: 0, source: "approved-proposal" }, now);
  assert.ok(effectivePacing(planned, now).factor < 1);
  const later = new Date(now.getTime() + 60 * 86_400_000);
  assert.equal(effectivePacing(planned, later).factor, 1);
  assert.equal(pacedTasksPerDay(planned, 3, later), 3);
  // Legacy lifetime totals stop steering after the window.
  const legacy: AgentMemory = { ...consent, pacing: {
    planned: 100, completed: 5, factor: 0.4, updatedAt: now.toISOString(),
  } };
  assert.equal(effectivePacing(legacy, later).factor, 1);
  let memory = recordPlanAdherence(consent,
    { planned: 4, completed: 0, source: "approved-proposal" }, now);
  memory = recordTaskCompletion(memory, { delta: 1, source: "student-action" }, now);
  const afterComplete = effectivePacing(memory, now).factor;
  memory = recordTaskCompletion(memory, { delta: -1, source: "student-action" }, now);
  assert.ok(effectivePacing(memory, now).factor <= afterComplete);
  // Planner UI only counts Eddy-tagged tasks.
  const section = readFileSync(new URL("../components/workspace-section.tsx", import.meta.url), "utf8");
  assert.match(section, /t\.source==="eddy"/);
  const panel = readFileSync(new URL("../components/agent-panel.tsx", import.meta.url), "utf8");
  assert.match(panel, /source: "eddy"/);
});

test("brain: feedback/gaps are read back; past exams expire everywhere", () => {
  let memory = recordFeedback(consent, { id: "f1", rating: "down" }, now);
  memory = recordFeedback(memory, { id: "f2", rating: "down" }, now);
  memory = recordGap(memory, { id: "g1", topic: "ignored" }, now);
  const summary = memoryPromptSummary(memory, now);
  assert.match(summary, /Recent feedback/);
  assert.match(summary, /dissatisfied/);
  assert.match(summary, /could not answer/);
  const withPastExam: AgentMemory = { ...consent, exams: [
    { id: "e1", course: "DBMS", date: "2026-01-01" },
    { id: "e2", course: "DBMS", date: "2027-02-31" },
    { id: "e3", course: "Networks", date: "2027-03-01" },
  ] };
  assert.deepEqual(upcomingExams(withPastExam, now).map((e) => e.id), ["e3"]);
  assert.deepEqual(parseAgentMemory(withPastExam, now)?.exams.map((e) => e.id), ["e3"]);
  assert.doesNotMatch(memoryPromptSummary(withPastExam, now), /2026-01-01/);
  const refused = applyApprovedMemoryProposal(consent,
    { kind: "exam", course: "DBMS", date: "2026-01-01" }, "approved-proposal", now, "e9");
  assert.equal(refused.exams.length, 0);
  // Old feedback/gaps expire on parse.
  const old: AgentMemory = { ...consent,
    feedback: [{ id: "f", rating: "up", at: "2026-01-01T00:00:00.000Z" }],
    gaps: [{ id: "g", topic: "unanswered-question", at: "2026-01-01T00:00:00.000Z" }] };
  assert.equal(parseAgentMemory(old, now)?.feedback.length, 0);
  assert.equal(parseAgentMemory(old, now)?.gaps.length, 0);
});

test("brain: outcome wiring — topic-level, partial sessions flush, consent at send", () => {
  assert.equal(outcomeTopic({ topic: "Triggers", prompt: "What is x?", fallbackTitle: "Deck" }), "Triggers");
  assert.match(outcomeTopic({ prompt: "What is a database trigger?", fallbackTitle: "DBMS deck" }),
    /Database trigger/);
  const quiz = readFileSync(new URL("../components/exam-quiz.tsx", import.meta.url), "utf8");
  const cards = readFileSync(new URL("../components/flashcard-study.tsx", import.meta.url), "utf8");
  for (const source of [quiz, cards]) {
    assert.match(source, /outcomeTopic/);
    assert.match(source, /outcomesRef\.current\.(outcomes\.)?length/); // unmount flush
    assert.doesNotMatch(source, /topic: (quiz|deck)\.title/);
  }
  // Consent timing: receiver re-reads fresh workspace consent.
  const section = readFileSync(new URL("../components/workspace-section.tsx", import.meta.url), "utf8");
  assert.match(section, /if\(!d\.agentMemory\?\.consent\)return d/);
  // Unit proof the recorder itself lands topics when consent is on.
  const memory = recordOutcomes(consent, [
    { topic: "Database trigger", course: "DBMS", correct: true },
    { topic: "Normal forms", course: "DBMS", correct: false },
  ], now);
  assert.equal(memory.topics.length, 2);
});

test("brain: snapshot truncation disclosed; long titles truncate, never hard-fail", () => {
  const longTitle = "T".repeat(500);
  const parsed = parseAgentSnapshot({
    ...snapshot,
    decks: [{ id: "d", title: longTitle, course: "DBMS", cards: [] }],
    documents: Array.from({ length: 30 }, (_, i) => ({
      path: `user-1/doc-${i}.pdf`, course: "DBMS", displayName: longTitle, markdown: "# A\nbody",
    })),
  });
  assert.ok(parsed);
  assert.equal(parsed.decks[0].title.length, 200);
  assert.match(snapshotTruncationNote(parsed) ?? "", /24 of 30 documents/);
  assert.match(snapshotTruncationNote(parsed) ?? "", /shortened/);
  const ws = { ...emptyWorkspace(), decks: [{
    id: "d1", title: longTitle, course: "DBMS", createdAt: now.toISOString(),
    cards: Array.from({ length: 600 }, (_, i) => ({
      id: `c${i}`, front: `card ${i}`, back: "a",
      review: { intervalDays: 1, nextReviewAt: now.toISOString(), lapses: i, reps: 1, history: [] },
    })),
  }] };
  const built = buildAgentSnapshot(ws, "user-1");
  assert.equal(built.decks[0].cards.length, 500);
  assert.match(snapshotTruncationNote(built) ?? "", /500 of 600 flashcards/);
  assert.ok(parseAgentSnapshot(built));
});

test("brain: retrieval excerpts centre on match and preserve code", () => {
  const hits = retrieveChunks(snapshot, "normalisation functional dependencies");
  assert.ok(hits.length >= 1);
  const excerpt = excerptAround(snapshot.documents[0].markdown,
    "normalisation functional dependencies", 400);
  assert.match(excerpt, /Normalisation removes redundancy/);
  const code = excerptAround(snapshot.documents[0].markdown, "CREATE TRIGGER audit_log", 400);
  assert.match(code, /\n {2}AFTER INSERT ON orders\n/);
  // Common words alone never become citations.
  assert.equal(retrieveChunks(snapshot, "what is the and how does it").length, 0);
});

test("brain: fabricated citations stripped; confidence is evidence, not count", async () => {
  const checked = validateAnswerCitations(
    "Triggers fire automatically [DBMS slides — Triggers]. Also see [Fake Book — Chapter 9].",
    [{ citation: "[DBMS slides — Triggers]", document: "DBMS slides", section: "Triggers", score: 3 }],
  );
  assert.equal(checked.citedValid, 1);
  assert.equal(checked.stripped, 1);
  assert.doesNotMatch(checked.answer, /Fake Book/);
  assert.equal(evidenceConfidence({ toolSuccesses: 0, citedValid: 0, topScore: 9, answerLength: 200 }), "low");
  assert.equal(evidenceConfidence({ toolSuccesses: 2, citedValid: 0, topScore: 0, answerLength: 200 }), "medium");
  const outcome = await runAgentHarness({
    model: scripted([
      { toolCalls: [{ name: "search_documents", args: { query: "database trigger integrity" } }] },
      { text: "A trigger fires automatically and enforces integrity [Invented Slides — Secrets]. That is the whole story here." },
    ]),
    snapshot, memory: consent, goal: "Find triggers in my materials",
    budgetAssistantCredits: 2, now,
  });
  assert.doesNotMatch(outcome.answer, /Invented Slides/);
  assert.match(outcome.answer, /citation removed/);
  assert.ok(outcome.audit.some((e) => e.action === "citations-stripped"));
});

test("brain: council guard catches short verbatim, reworded lifts and personal data", () => {
  assert.ok(councilTopicRefusal("fires automatically on insert update", snapshot)); // 5 verbatim
  assert.ok(councilTopicRefusal("trigger enforces integrity rules database engine", snapshot)); // reworded lift
  assert.ok(councilTopicRefusal("my GPA and transcript grades", snapshot));
  assert.ok(councilTopicRefusal("please explain this whole long sentence about database triggers to me right now today", snapshot));
  assert.equal(councilTopicRefusal("database triggers", snapshot), null);
  assert.equal(councilTopicRefusal("password hashing", snapshot), null);
});

test("brain: harness timeout aborts the model call signal", async () => {
  let aborted = false;
  const outcome = await runAgentHarness({
    model: ({ signal }) => new Promise((resolve) => {
      signal?.addEventListener("abort", () => { aborted = true; });
      setTimeout(() => resolve({ text: "too late, this answer should never be delivered to anyone" }), 200);
    }),
    snapshot, memory: consent, goal: "Explain triggers",
    budgetAssistantCredits: 2, timeoutMs: 20, now,
  });
  assert.equal(aborted, true);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.credits.baseAssistant, 0);
});
