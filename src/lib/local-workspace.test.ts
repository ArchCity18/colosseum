import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  parseWorkspaceData,
  persistWorkspace,
  readWorkspace,
  setActiveWorkspaceUser,
  type WorkspaceData,
} from "./local-workspace";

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

describe("workspace parse cache (flashcard performance)", () => {
  test("reuses validated items by identity, still validates new items", () => {
    const deck = {
      id: "d1", title: "DBMS", course: "DBS", createdAt: "2026-01-01",
      cards: [{ id: "c1", front: "Q", back: "A" }],
    };
    const first = parseWorkspaceData({ decks: [deck] });
    // Same item object handed back (the rating-a-card update path):
    // validation result is reused, not recomputed.
    const second = parseWorkspaceData({ decks: [deck] });
    assert.equal(second.decks[0], first.decks[0]);
    // The parsed output itself is also recognised on the next write.
    const third = parseWorkspaceData({ decks: [first.decks[0]] });
    assert.equal(third.decks[0], first.decks[0]);
    // A changed deck is a new object and is validated fresh, including
    // dropping it when malformed.
    const changed = parseWorkspaceData({ decks: [{ ...deck, title: 42 }] });
    assert.equal(changed.decks.length, 0);
    const renamed = parseWorkspaceData({ decks: [{ ...deck, title: "Renamed" }] });
    assert.equal(renamed.decks[0].title, "Renamed");
    assert.notEqual(renamed.decks[0], first.decks[0]);
  });

  test("readWorkspace parses once until storage actually changes", () => {
    const store = new Map<string, string>();
    const events: string[] = [];
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
      },
      dispatchEvent: (e: Event) => { events.push(e.type); return true; },
    };
    try {
      setActiveWorkspaceUser("perf-test-user");
      const deck = {
        id: "d1", title: "DBMS", course: "DBS", createdAt: "2026-01-01",
        cards: [{ id: "c1", front: "Q", back: "A" }],
      };
      const initial = { ...parseWorkspaceData({}), decks: [deck] } as WorkspaceData;
      const saved = persistWorkspace(initial);
      assert.equal(saved.ok, true);
      assert.equal(saved.dropped, false);
      // Listeners re-reading after the write get the same object back:
      // no second JSON.parse/zod pass over the whole workspace.
      assert.equal(readWorkspace(), saved.data);
      assert.equal(readWorkspace(), saved.data);
      // Rating-style update: one deck replaced, everything else shared.
      const rated = {
        ...saved.data,
        decks: saved.data.decks.map((d) => ({ ...d, cards: d.cards.map((c) => ({ ...c, back: "A2" })) })),
      };
      const savedRated = persistWorkspace(rated);
      assert.equal(savedRated.ok, true);
      assert.equal(readWorkspace(), savedRated.data);
      assert.equal(readWorkspace().decks[0].cards[0].back, "A2");
      // External storage change (another tab) is picked up, not cached away.
      store.set(
        "colosseum.local-workspace.v2.perf-test-user",
        JSON.stringify({ decks: [{ ...deck, title: "From other tab" }] }),
      );
      assert.equal(readWorkspace().decks[0].title, "From other tab");
      // Dropped reporting is unchanged: a malformed item is reported.
      const withJunk = {
        ...savedRated.data,
        decks: [...savedRated.data.decks, { id: "bad" } as never],
      };
      assert.equal(persistWorkspace(withJunk).dropped, true);
      assert.ok(events.length >= 3);
    } finally {
      setActiveWorkspaceUser(null);
      delete (globalThis as Record<string, unknown>).window;
    }
  });
});
