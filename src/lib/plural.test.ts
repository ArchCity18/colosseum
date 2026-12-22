import assert from "node:assert/strict";
import test from "node:test";
import { countLabel } from "./plural";

test("countLabel pluralises regular nouns", () => {
  assert.equal(countLabel(0, "chapter"), "0 chapters");
  assert.equal(countLabel(1, "chapter"), "1 chapter");
  assert.equal(countLabel(2, "chapter"), "2 chapters");
  assert.equal(countLabel(1, "card"), "1 card");
  assert.equal(countLabel(1, "page"), "1 page");
});

test("countLabel supports irregular plurals", () => {
  assert.equal(countLabel(1, "quiz", "quizzes"), "1 quiz");
  assert.equal(countLabel(3, "quiz", "quizzes"), "3 quizzes");
  assert.equal(countLabel(1, "case study", "case studies"), "1 case study");
});
