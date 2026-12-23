import assert from "node:assert/strict";
import test from "node:test";
import { scheduleCard, isCardDue, calibrationMessage, textbookCheckpoints } from "./learning";
import { parseMarkdownBlocks, markdownToPlainText } from "./markdown-text";
import { parseCodeSegments } from "./code-text";
import { parseTranscriptText } from "./transcript-parse";
import { evaluateAcademicRecords, DEFAULT_ACADEMIC_SETTINGS } from "./academic";
import { filterShelf, buildCourseShelves } from "./course-library";
import { emptyWorkspace } from "./local-workspace";

test("early Easy reviews cap interval and keep valid dates", () => {
  let state = { intervalDays: 0, nextReviewAt: new Date().toISOString(), ease: 2.5, reps: 0, lapses: 0 };
  for (let i = 0; i < 30; i += 1) state = scheduleCard(state, "easy");
  assert.ok(state.intervalDays <= 365);
  assert.ok(!Number.isNaN(new Date(state.nextReviewAt).getTime()));
});

test("invalid review date is due, not permanently hidden", () => {
  assert.equal(isCardDue({ nextReviewAt: "junk" }), true);
});

test("fairly-sure wrong is not called well calibrated", () => {
  assert.doesNotMatch(calibrationMessage([{ confidence: "fairly-sure", correct: false }]) ?? "", /Well calibrated/);
});

test("textbook checkpoints never repeat a key term", () => {
  const chapter = {
    title: "T", objectives: [], introduction: "", summary: "", reviewQuestions: ["Q3?"],
    sections: [1, 2, 3].map((n) => ({ heading: `S${n}`, body: "x" })),
    keyTerms: [{ term: "Alpha", definition: "first" }],
  } as never;
  const prompts = textbookCheckpoints(chapter).map((c) => c.prompt);
  assert.equal(prompts.filter((p) => p.includes("Alpha")).length, 1);
  assert.ok(!prompts[0].includes("Q3?"));
});

test("markdown: #include is not a heading; ordered start preserved; copy keeps code clean", () => {
  const blocks = parseMarkdownBlocks("#include <stdio.h>\n\n3. third\n4. fourth");
  assert.ok(!blocks.some((b) => b.type === "heading"));
  const list = blocks.find((b) => b.type === "list");
  assert.equal(list?.type === "list" ? list.start : null, 3);
  const plain = markdownToPlainText("Before\n\n```java\nint x = 1;\n```\n\nAfter");
  assert.match(plain, /int x = 1;/);
  assert.doesNotMatch(plain, /^java$/m);
});

test("inline triple backticks stay text; fence metadata excluded", () => {
  assert.equal(parseCodeSegments("Use ``` to start a fence, then code")[0].type, "text");
  const seg = parseCodeSegments("```python title=x\nprint(1)\n```");
  assert.equal(seg[0].type === "code" ? seg[0].code : "", "print(1)");
});

test("transcript: 4-digit/lowercase codes parse; impossible points rejected", () => {
  const rows = parseTranscriptText("math1001 Calculus I 100 1 3 66 7.50 C+ purc107 Communication 100 1 3 66 30.00 C+", "Level 100 Sem 1");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].code, "MATH1001");
  assert.equal(parseTranscriptText("Course, Credits, Grade, Points\nBio, 999, A, 999", "T").length, 0);
});

test("academic: force-excluded repeat does not erase earlier attempt; same name different levels both count", () => {
  const base = { credits: 3, grade: "A", points: 4, createdAt: "2026-01-01" };
  const report = evaluateAcademicRecords([
    { ...base, id: "1", term: "Level 100 Sem 1", code: "BIO101", course: "Bio" },
    { ...base, id: "2", term: "Level 100 Sem 2", code: "BIO101", course: "Bio", forceExcluded: true },
    { ...base, id: "3", term: "Level 100 Sem 1", course: "Project" },
    { ...base, id: "4", term: "Level 400 Sem 1", course: "Project" },
  ], DEFAULT_ACADEMIC_SETTINGS);
  assert.equal(report.evaluatedCourses.filter((c) => c.includedInGpa).length, 3);
});

test("course shelf search recomputes total including resources", () => {
  const data = { ...emptyWorkspace(), resources: [{ id: "r", name: "Slides", course: "Databases", fileName: "s.pdf", size: 1, createdAt: "" }] };
  const shelf = buildCourseShelves(data, []).find((s) => s.name === "Databases")!;
  assert.equal(shelf.total, 1);
  assert.equal(filterShelf(shelf, "nomatch").total, 0);
  assert.equal(filterShelf(shelf, "slides").total, 1);
});
