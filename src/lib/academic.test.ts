import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  calculateCgpa,
  calculateGpa,
  DEFAULT_ACADEMIC_SETTINGS,
  evaluateAcademicRecords,
  isTargetFeasible,
  projectCgpa,
  requiredFutureGpa,
} from "./academic";

describe("academic calculations", () => {
  test("credit-weighted term GPA", () => {
    assert.equal(
      calculateGpa([
        { credits: 3, gradePoints: 4, included: true },
        { credits: 1, gradePoints: 2, included: true },
      ]),
      3.5
    );
  });

  test("excluded courses are omitted", () => {
    assert.equal(
      calculateGpa([
        { credits: 3, gradePoints: 4, included: true },
        { credits: 3, gradePoints: 0, included: false },
      ]),
      4
    );
  });

  test("empty record has no CGPA", () => {
    assert.equal(calculateCgpa([]), null);
  });

  test("required future average and feasibility", () => {
    assert.equal(requiredFutureGpa(3, 30, 30, 3.5), 4);
    assert.equal(isTargetFeasible(requiredFutureGpa(2, 30, 10, 3.5), 4), false);
    assert.equal(requiredFutureGpa(3, 30, 0, 3.5), null);
  });

  test("credit-weighted projection", () => {
    assert.equal(projectCgpa(3, 30, 4, 30), 3.5);
  });

  test("latest repeat counts and withdrawn courses are excluded", () => {
    const report = evaluateAcademicRecords(
      [
        { id: "1", term: "Fall 2025", code: "BIO101", course: "Biology", credits: 3, grade: "F", points: 0, status: "completed", createdAt: "2025-12-01T00:00:00Z" },
        { id: "2", term: "Spring 2026", code: "BIO101", course: "Biology", credits: 3, grade: "A", points: 4, status: "repeated", createdAt: "2026-05-01T00:00:00Z" },
        { id: "3", term: "Spring 2026", code: "CHEM101", course: "Chemistry", credits: 3, grade: "W", points: 0, status: "withdrawn", createdAt: "2026-05-01T00:00:00Z" },
      ],
      DEFAULT_ACADEMIC_SETTINGS
    );
    assert.equal(report.cgpa, 4);
    assert.equal(report.totalCredits, 3);
  });
});
