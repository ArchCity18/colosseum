import assert from "node:assert/strict";
import test from "node:test";
import { parseTranscriptTable, parseTranscriptText } from "./transcript-parse";

const ghanaBlob =
  "Course Code Course Title Level Sem Credit Mark Weighted/GPA Grade Remark " +
  "PURC107 Communication Skills I 100 1 3 66 7.50 C+ Average " +
  "PBIT104 Basic Statistics 100 2 2 80 8.00 A Excellent " +
  "PBIT102 C Programming 100 2 2 80 8.00 A Excellent " +
  "PURC108 Communication Skills II 100 2 3 71 9.00 B Good " +
  "PBIT201 Discrete Mathematics 200 1 3 52 4.50 D+ Below Average";

test("parses a space-separated Ghana transcript pasted as one paragraph", () => {
  const rows = parseTranscriptTable(ghanaBlob);
  assert.equal(rows.length, 5);
  assert.deepEqual(rows[0], {
    term: "Level 100 Sem 1",
    code: "PURC107",
    course: "Communication Skills I",
    credits: 3,
    grade: "C+",
    points: 2.5,
    confidence: "high",
  });
  assert.equal(rows[1].points, 4);
  assert.equal(rows[3].term, "Level 100 Sem 2");
  assert.equal(rows[3].points, 3);
  assert.equal(rows[4].points, 1.5);
});

test("parses newline and tab separated transcript rows", () => {
  const rows = parseTranscriptTable(
    "PBIT104\tBasic Statistics\t100\t2\t2\t80\t8.00\tA\tExcellent\nPURC101 French I 100 1 2 79 7.00 B+ Very Good"
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[1].course, "French I");
  assert.equal(rows[1].points, 3.5);
});

test("falls back to delimited lines", () => {
  const rows = parseTranscriptText("Fall 2026, BIO204, Cell Biology, 3, A, 4.0", "Current term");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].course, "Cell Biology");
  assert.equal(rows[0].points, 4);
});

test("returns nothing for unrelated text", () => {
  assert.deepEqual(parseTranscriptText("hello world, no grades here", "Current term"), []);
});

test("Stage A: transcript rows/lines bounded", () => {
  const many = Array.from({ length: 5000 }, (_, i) => `Fall, C${i}, Course ${i}, 3, A, 4.0`).join("\n");
  assert.ok(parseTranscriptText(many, "T").length <= 200);
});
