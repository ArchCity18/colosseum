import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseWorkspaceData } from "./local-workspace";

describe("parseWorkspaceData", () => {
  test("rejects non-object storage", () => {
    const data = parseWorkspaceData("not an object");
    assert.deepEqual(data.tasks, []);
    assert.deepEqual(data.results, []);
  });

  test("keeps valid items and drops malformed ones", () => {
    const data = parseWorkspaceData({
      tasks: [
        { id: "t1", title: "Revise", course: "Biology", dueAt: "", completed: false, createdAt: "2026-01-01" },
        { id: "t2", title: 42 },
        "junk",
      ],
      results: [
        { id: "r1", term: "Fall 2026", course: "Biology", credits: 3, grade: "A", points: 4, createdAt: "2026-01-01" },
        { id: "r2", term: "Fall 2026", course: "Bad credits", credits: -3, grade: "A", points: 4, createdAt: "2026-01-01" },
      ],
    });
    assert.equal(data.tasks.length, 1);
    assert.equal(data.tasks[0].title, "Revise");
    assert.equal(data.results.length, 1);
  });

  test("preserves collapsed history preference and defaults safely", () => {
    assert.equal(parseWorkspaceData({ assistantHistoryCollapsed: true }).assistantHistoryCollapsed, true);
    assert.equal(parseWorkspaceData({ assistantHistoryCollapsed: "yes" }).assistantHistoryCollapsed, false);
    assert.equal(parseWorkspaceData({}).assistantHistoryCollapsed, false);
  });

  test("falls back to default academic settings when stored settings are invalid", () => {
    const data = parseWorkspaceData({ academicSettings: { schemeId: "made-up", scaleMax: -1 } });
    assert.equal(data.academicSettings?.schemeId, "us-4.0");
    assert.equal(data.academicSettings?.scaleMax, 4);
  });
});
