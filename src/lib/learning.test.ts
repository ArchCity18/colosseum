import assert from "node:assert/strict";
import test from "node:test";
import {
  assistantModeInstruction, calibrationMessage, calibrationStats, dueQueue, interleave,
  intervalLabel, migrateSrsState, parseAssistantStudyMode, scheduleCard, textbookCheckpoints,
} from "./learning";

const now = new Date("2026-12-22T08:00:00Z");

test("SM-2-lite scheduling: again relearns, good grows by ease, easy boosts", () => {
  const fresh = migrateSrsState(undefined, now);
  assert.equal(fresh.ease, 2.5);
  assert.equal(scheduleCard(fresh, "again", now).nextReviewAt, "2026-12-22T08:10:00.000Z");
  assert.equal(scheduleCard(fresh, "good", now).intervalDays, 1);
  const day1 = { ...fresh, intervalDays: 1, reps: 1 };
  assert.equal(scheduleCard(day1, "good", now).intervalDays, 6);
  const day6 = { ...fresh, intervalDays: 6, reps: 2 };
  assert.equal(scheduleCard(day6, "good", now).intervalDays, 15);
  assert.ok(scheduleCard(day6, "easy", now).intervalDays > 15);
  assert.equal(scheduleCard(day6, "again", now).lapses, 1);
  assert.equal(scheduleCard(day6, "again", now).reps, 0);
  assert.equal(intervalLabel(fresh, "again"), "10 min");
  assert.equal(intervalLabel(fresh, "good"), "1 day");
});

test("migration defaults old cards to due now with history reps", () => {
  const migrated = migrateSrsState({ intervalDays: 3, history: [{}, {}] }, now);
  assert.equal(migrated.reps, 2);
  assert.equal(migrated.nextReviewAt, now.toISOString());
});

test("due queue puts overdue reviews before new cards", () => {
  const cards = [
    { id: "new", review: undefined },
    { id: "overdue", review: { nextReviewAt: "2026-12-20T00:00:00Z", history: [{}] } },
    { id: "future", review: { nextReviewAt: "2027-01-01T00:00:00Z", history: [{}] } },
  ];
  assert.deepEqual(dueQueue(cards, now.getTime()).map((c) => c.id), ["overdue", "new"]);
});

test("calibration stats expose certain-but-wrong", () => {
  const entries = [
    { confidence: "certain" as const, correct: false },
    { confidence: "certain" as const, correct: true },
    { confidence: "guessing" as const, correct: true },
  ];
  const stats = calibrationStats(entries);
  assert.equal(stats.certainWrong, 1);
  assert.equal(stats.byConfidence.find((b) => b.value === "certain")?.accuracy, 50);
  assert.match(calibrationMessage(entries) ?? "", /Certain but wrong/);
});

test("interleaving round-robins across decks", () => {
  assert.deepEqual(interleave([["a1", "a2"], ["b1", "b2"], ["c1"]], 5), ["a1", "b1", "c1", "a2", "b2"]);
  assert.deepEqual(interleave([[], []], 5), []);
});

test("textbook checkpoints: one per section, answer hidden content present", () => {
  const chapter = {
    title: "Loops", objectives: [], introduction: "", summary: "",
    sections: [{ heading: "Accumulator", body: "x" }, { heading: "Bounds", body: "y" }],
    keyTerms: [{ term: "Accumulator", definition: "Carries a running total." }],
    reviewQuestions: ["Why start a sum at zero?"],
  };
  const checkpoints = textbookCheckpoints(chapter);
  assert.equal(checkpoints.length, 2);
  assert.match(checkpoints[0].prompt, /define “Accumulator”/);
  assert.match(checkpoints[0].answer, /running total/);
  assert.match(checkpoints[1].prompt, /Summarise “Bounds”/);
});

test("assistant study modes parse and instruct", () => {
  assert.equal(parseAssistantStudyMode("try-first"), "try-first");
  assert.equal(parseAssistantStudyMode("bogus"), "normal");
  assert.match(assistantModeInstruction("try-first"), /attempt/);
  assert.match(assistantModeInstruction("explain-back"), /misconception/);
  assert.equal(assistantModeInstruction("normal"), "");
});
