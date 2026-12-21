import assert from "node:assert/strict";
import test from "node:test";
import {
  assistantCodeInstruction,
  isProgrammeId,
  isTechnicalProgramme,
  programmeLabel,
  studySetCodeInstruction,
} from "./programme";
import { buildStudySetPrompt, studySetSizeForPages } from "./study-set-size";

test("technical programmes are CS, IT, software/computer/other engineering", () => {
  for (const id of ["computer-science", "information-technology", "software-engineering", "computer-engineering", "other-engineering"] as const) {
    assert.equal(isTechnicalProgramme({ id }), true, id);
  }
  for (const id of ["mathematics-statistics", "business", "health", "humanities-social-sciences", "other"] as const) {
    assert.equal(isTechnicalProgramme({ id }), false, id);
  }
  assert.equal(isTechnicalProgramme(null), false);
  assert.equal(isTechnicalProgramme(undefined), false);
});

test("custom Other programme is technical only when the name clearly says so", () => {
  assert.equal(isTechnicalProgramme({ id: "other", customLabel: "Data Science" }), true);
  assert.equal(isTechnicalProgramme({ id: "other", customLabel: "Cybersecurity" }), true);
  assert.equal(isTechnicalProgramme({ id: "other", customLabel: "Law" }), false);
  assert.equal(programmeLabel({ id: "other", customLabel: "Data Science" }), "Data Science");
  assert.equal(programmeLabel({ id: "information-technology" }), "Information Technology");
});

test("programme id validation rejects unknown values", () => {
  assert.equal(isProgrammeId("computer-science"), true);
  assert.equal(isProgrammeId("astrophysics"), false);
  assert.equal(isProgrammeId(42), false);
});

test("IDE instruction appears for technical programmes and not others", () => {
  const technical = studySetCodeInstruction({ id: "computer-science" });
  assert.match(technical, /fenced code block with a language tag/);
  assert.match(technical, /complete, runnable code/);
  assert.match(technical, /Do not force code/);
  assert.equal(studySetCodeInstruction({ id: "business" }), "");
  assert.equal(studySetCodeInstruction(null), "");

  const assistant = assistantCodeInstruction({ id: "information-technology" });
  assert.match(assistant, /Information Technology/);
  assert.match(assistant, /```output/);
  assert.equal(assistantCodeInstruction({ id: "health" }), "");
});

test("study-set prompt keeps tier counts and adds IDE rules only for technical programmes", () => {
  const size = studySetSizeForPages(24);
  const technical = buildStudySetPrompt(size, "multiple-choice", { id: "information-technology" });
  assert.match(technical, /exactly 18 flashcards/);
  assert.match(technical, /exactly 20 questions: exactly 6 case-study/);
  assert.match(technical, /IDE/);

  const plain = buildStudySetPrompt(size, "multiple-choice", { id: "business" });
  assert.match(plain, /exactly 20 questions: exactly 6 case-study/);
  assert.doesNotMatch(plain, /fenced code block/);

  const unset = buildStudySetPrompt(size, "essay");
  assert.match(unset, /exactly 8 questions: exactly 3 case-study/);
  assert.doesNotMatch(unset, /fenced code block/);
});
