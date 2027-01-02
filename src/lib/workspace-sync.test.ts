import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { emptyWorkspace, type WorkspaceData } from "./local-workspace";
import {
  CURRENT_SYNC_SCHEMA_VERSION,
  WORKSPACE_SECTIONS,
  exceedsSectionLimit,
  isEmptySectionPayload,
  itemIdFor,
  joinWorkspace,
  mergeSection,
  isNewerSyncVersion,
  mergeSectionMaps,
  normalizePayload,
  partitionSectionsByVersion,
  payloadsEqual,
  sectionChanged,
  splitWorkspace,
  stampChanges,
  syncVersionOf,
  toSnapshotMap,
  type SectionMap,
  type SectionPayload,
  type WorkspaceSection,
} from "./workspace-sync";

const T1 = "2026-12-20T10:00:00.000Z";
const T2 = "2026-12-20T11:00:00.000Z";
const T3 = "2026-12-20T12:00:00.000Z";
const T4 = "2026-12-20T13:00:00.000Z";

function deck(id: string, title: string, createdAt = T1) {
  return { id, title, course: "CS", cards: [{ id: `${id}-c1`, front: "q", back: "a" }], createdAt };
}
function task(id: string, title: string, createdAt = T1) {
  return { id, title, course: "CS", dueAt: T3, completed: false, createdAt };
}

test("union merge keeps items from both sides, in both directions", () => {
  const local: SectionPayload = { items: [deck("d1", "One")], meta: {}, tombstones: {} };
  const remote: SectionPayload = { items: [deck("d2", "Two", T2)], meta: {}, tombstones: {} };
  const ab = mergeSection("decks", local, remote);
  const ba = mergeSection("decks", remote, local);
  assert.deepEqual(ab, ba, "merge is symmetric so devices converge");
  assert.deepEqual(
    (ab.items as { id: string }[]).map((item) => item.id).sort(),
    ["d1", "d2"],
  );
  // An empty server payload never wipes richer local data (first login).
  const firstLogin = mergeSection("decks", local, { items: [], meta: {}, tombstones: {} });
  assert.equal((firstLogin.items as unknown[]).length, 1);
  const freshDevice = mergeSection("decks", { items: [], meta: {}, tombstones: {} }, remote);
  assert.equal((freshDevice.items as unknown[]).length, 1);
});

test("same item edited on both devices resolves last-write-wins by meta stamp", () => {
  const older: SectionPayload = { items: [deck("d1", "Old title")], meta: { d1: T1 }, tombstones: {} };
  const newer: SectionPayload = { items: [deck("d1", "New title")], meta: { d1: T2 }, tombstones: {} };
  for (const merged of [mergeSection("decks", older, newer), mergeSection("decks", newer, older)]) {
    assert.equal((merged.items as { title: string }[])[0].title, "New title");
    assert.equal(merged.meta?.d1, T2);
  }
  // Without meta stamps (pre-sync items) the item's own dates rule:
  // a chat updated later wins over the stale copy.
  const chatA = { id: "c1", title: "A", createdAt: T1, updatedAt: T1, messages: [] };
  const chatB = { ...chatA, title: "B", updatedAt: T2 };
  const mergedChat = mergeSection("chats", { items: [chatA] }, { items: [chatB] });
  assert.equal((mergedChat.items as { title: string }[])[0].title, "B");
});

test("tombstone deletes everywhere; a later edit resurrects", () => {
  const alive: SectionPayload = { items: [deck("d1", "Deck")], meta: { d1: T1 }, tombstones: {} };
  const deleted: SectionPayload = { items: [], meta: {}, tombstones: { d1: T2 } };
  const merged = mergeSection("decks", alive, deleted);
  assert.equal((merged.items as unknown[]).length, 0, "deletion propagates instead of union resurrecting it");
  assert.equal(merged.tombstones?.d1, T2, "tombstone is kept so other devices learn of the deletion");

  const editedAfterDelete: SectionPayload = {
    items: [deck("d1", "Deck, edited after")],
    meta: { d1: T3 },
    tombstones: {},
  };
  const resurrected = mergeSection("decks", editedAfterDelete, deleted);
  assert.equal((resurrected.items as { title: string }[])[0].title, "Deck, edited after");
});

test("stampChanges stamps new/changed items, tombstones deletions, leaves the rest", () => {
  const before: WorkspaceData = {
    ...emptyWorkspace(),
    decks: [deck("d1", "One"), deck("d2", "Two")],
    tasks: [task("t1", "Read")],
  };
  const snapshot = toSnapshotMap(splitWorkspace(before));
  const after: WorkspaceData = {
    ...before,
    decks: [deck("d1", "One, renamed"), deck("d3", "Three", T2)],
    tasks: [task("t1", "Read")],
  };
  const stamped = stampChanges(snapshot, after, T3);
  assert.equal(stamped.decks?.meta?.d1, T3, "changed item stamped");
  assert.equal(stamped.decks?.meta?.d3, T3, "new item stamped");
  assert.equal(stamped.decks?.tombstones?.d2, T3, "deleted item tombstoned");
  assert.equal(stamped.tasks?.meta?.t1, undefined, "unchanged item keeps no fresh stamp");
  assert.equal(sectionChanged("decks", snapshot.decks, stamped.decks as SectionPayload), true);
  assert.equal(sectionChanged("tasks", snapshot.tasks, stamped.tasks as SectionPayload), false);
  // Stamping again with no further edits is a no-op against the new snapshot.
  const snapshot2 = toSnapshotMap(stamped);
  const restamped = stampChanges(snapshot2, after, T4);
  assert.equal(sectionChanged("decks", snapshot2.decks, restamped.decks as SectionPayload), false);
});

test("settings values merge last-write-wins; untouched defaults never win", () => {
  const custom = { schemeId: "ghana-4.0", scaleMax: 4, repeatPolicy: "latest_only", targetCgpa: 3.6, currentSemester: "L300 S1" };
  const stampedCustom: SectionPayload = { value: custom, valueUpdatedAt: T1 };
  const freshDefault: SectionPayload = { value: emptyWorkspace().academicSettings };
  const merged = mergeSection("academicSettings", freshDefault, stampedCustom);
  assert.deepEqual(merged.value, custom, "a fresh device's default settings do not overwrite real ones");
  assert.equal(isEmptySectionPayload("academicSettings", freshDefault), true);
  assert.equal(isEmptySectionPayload("academicSettings", stampedCustom), false);

  const older: SectionPayload = { value: "normal", valueUpdatedAt: T1 };
  const newer: SectionPayload = { value: "try-first", valueUpdatedAt: T2 };
  assert.equal(mergeSection("assistantStudyMode", older, newer).value, "try-first");
  assert.equal(mergeSection("assistantStudyMode", newer, older).value, "try-first");
  // Clearing a value is an explicit-null stamped change and
  // propagates (Stage E). Bare undefined is corrupt/unset and
  // never beats a set value, however fresh its stamp.
  const cleared: SectionPayload = { value: null, valueUpdatedAt: T3 };
  assert.equal(mergeSection("programme", { value: { id: "cs" }, valueUpdatedAt: T1 }, cleared).value, null);
  const corrupt: SectionPayload = { value: undefined, valueUpdatedAt: T3 };
  assert.deepEqual(
    mergeSection("programme", { value: { id: "cs" }, valueUpdatedAt: T1 }, corrupt).value,
    { id: "cs" });
});

test("documentMeta is keyed by path and confidenceLog by its own entry", () => {
  assert.equal(itemIdFor("documentMeta", { path: "u/a.pdf", course: "CS" }), "u/a.pdf");
  assert.equal(
    itemIdFor("confidenceLog", { confidence: "certain", correct: true, at: T1 }),
    `${T1}|certain|1`,
  );
  const local: SectionPayload = {
    items: [{ path: "u/a.pdf", course: "CS" }],
    meta: { "u/a.pdf": T2 },
    tombstones: {},
  };
  const remote: SectionPayload = {
    items: [
      { path: "u/a.pdf", course: "Maths" },
      { path: "u/b.pdf", course: "CS" },
    ],
    meta: { "u/a.pdf": T1 },
    tombstones: {},
  };
  const merged = mergeSection("documentMeta", local, remote);
  const byPath = new Map(
    (merged.items as { path: string; course: string }[]).map((item) => [item.path, item.course]),
  );
  assert.equal(byPath.get("u/a.pdf"), "CS", "newer course assignment wins");
  assert.equal(byPath.get("u/b.pdf"), "CS", "remote-only document survives");

  const logA: SectionPayload = { items: [{ confidence: "guessing", correct: false, at: T1 }], meta: {}, tombstones: {} };
  const logB: SectionPayload = { items: [{ confidence: "certain", correct: true, at: T2 }], meta: {}, tombstones: {} };
  const log = mergeSection("confidenceLog", logA, logB);
  assert.deepEqual(
    (log.items as { at: string }[]).map((item) => item.at),
    [T1, T2],
    "confidence entries union in chronological order",
  );
});

test("split/join round-trips the whole workspace", () => {
  const data: WorkspaceData = {
    ...emptyWorkspace(),
    decks: [deck("d1", "One")],
    tasks: [task("t1", "Read")],
    programme: { id: "computer-science" } as WorkspaceData["programme"],
    assistantHistoryCollapsed: true,
    assistantStudyMode: "try-first",
    documentMeta: [{ path: "u/a.pdf", course: "CS" }],
    confidenceLog: [{ confidence: "certain", correct: true, at: T1 }],
  };
  const joined = joinWorkspace(splitWorkspace(data));
  assert.deepEqual(joined.decks, data.decks);
  assert.deepEqual(joined.tasks, data.tasks);
  assert.equal(joined.programme?.id, data.programme?.id);
  assert.equal(joined.assistantHistoryCollapsed, true);
  assert.equal(joined.assistantStudyMode, "try-first");
  assert.deepEqual(joined.documentMeta, data.documentMeta);
  assert.deepEqual(joined.confidenceLog, data.confidenceLog);
  // Merging a workspace with itself changes nothing.
  const sections = splitWorkspace(data);
  assert.deepEqual(mergeSectionMaps(sections, sections), mergeSectionMaps(sections, {}));
});

test("size guard mirrors the 8 MiB SQL bound", () => {
  assert.equal(exceedsSectionLimit({ items: [deck("d1", "small")] }), false);
  assert.equal(exceedsSectionLimit({ value: "x".repeat(9 * 1024 * 1024) }), true);
});

test("migration 0018 guards: own-row RLS, cascade, size check, CAS function", () => {
  const sql = readFileSync(
    new URL("../../supabase/migrations/0018_workspace_sync.sql", import.meta.url),
    "utf8",
  );
  assert.match(sql, /references auth\.users\(id\) on delete cascade/);
  assert.match(sql, /primary key \(user_id, section\)/);
  assert.match(sql, /pg_column_size\(data\) <= 8388608/);
  assert.match(sql, /alter table public\.workspace_sections enable row level security/);
  for (const verb of ["select", "insert", "update", "delete"]) {
    assert.match(sql, new RegExp(`for ${verb} to authenticated`), `${verb} policy exists`);
  }
  assert.equal(
    (sql.match(/user_id = \(select auth\.uid\(\)\)/g) ?? []).length >= 5,
    true,
    "every policy is own-row only",
  );
  assert.match(sql, /revoke all on table public\.workspace_sections from public, anon/);
  assert.match(sql, /grant select, insert, update, delete on table public\.workspace_sections to authenticated/);
  // Every client section is allowed by SQL: 0018 originally, agent
  // sections added by 0025, guideState by 0028 (checked together so
  // none drifts).
  const sql0025 = readFileSync(
    new URL("../../supabase/migrations/0025_agent_sections.sql", import.meta.url), "utf8");
  const sql0028 = readFileSync(
    new URL("../../supabase/migrations/0028_guide_section.sql", import.meta.url), "utf8");
  for (const section of WORKSPACE_SECTIONS) {
    assert.ok(
      sql.includes(`'${section}'`) || sql0025.includes(`'${section}'`) || sql0028.includes(`'${section}'`),
      `section ${section} allowed by SQL`);
  }
  assert.match(sql0025, /'agentMemory', 'agentAudit'/);
  assert.match(sql, /create or replace function public\.push_workspace_section/);
  assert.match(sql, /security invoker/, "CAS runs under the caller's RLS, not definer rights");
  assert.match(sql, /on conflict \(user_id, section\) do nothing/, "insert path is create-only");
  assert.match(sql, /and revision = p_expected_revision/, "update path is compare-and-swap");
  assert.match(sql, /'conflict', true/, "conflicts are reported, not silently overwritten");
  assert.match(sql, /revoke all on function public\.push_workspace_section\(text, jsonb, bigint, text\) from public, anon/);
});

/**
 * A fake server + device pair exercising the same algorithm the
 * provider runs: stamp against the snapshot, pull, merge, push with
 * compare-and-swap, retry the merge on conflict. This is the
 * two-device evidence for the design without a live Supabase.
 */
class FakeServer {
  rows = new Map<WorkspaceSection, { data: SectionPayload; revision: number }>();
  pull(): SectionMap {
    const out: SectionMap = {};
    for (const [section, row] of this.rows) out[section] = structuredClone(row.data);
    return out;
  }
  revision(section: WorkspaceSection): number {
    return this.rows.get(section)?.revision ?? 0;
  }
  push(section: WorkspaceSection, data: SectionPayload, expected: number): { ok: boolean; revision: number } {
    const current = this.revision(section);
    if (current !== expected) return { ok: false, revision: current };
    const revision = current + 1;
    this.rows.set(section, { data: structuredClone(data), revision });
    return { ok: true, revision };
  }
}

class FakeDevice {
  data: WorkspaceData;
  snapshot: SectionMap;
  revisions = new Map<WorkspaceSection, number>();
  pending = false;
  constructor(private server: FakeServer, initial: WorkspaceData = emptyWorkspace()) {
    this.data = initial;
    // Baseline seeded before first sync, exactly like the provider.
    this.snapshot = toSnapshotMap(splitWorkspace(initial));
  }
  edit(next: WorkspaceData) {
    this.data = next;
    this.pending = true;
  }
  sync(now: string): void {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const remote = this.server.pull();
      const local = stampChanges(this.snapshot, this.data, now);
      const merged = mergeSectionMaps(local, remote);
      this.data = joinWorkspace(merged);
      let conflict = false;
      for (const section of WORKSPACE_SECTIONS) {
        const payload = merged[section] as SectionPayload;
        if (payloadsEqual(section, payload, remote[section])) {
          this.revisions.set(section, this.server.revision(section));
          continue;
        }
        if (!remote[section] && isEmptySectionPayload(section, payload)) continue;
        const result = this.server.push(section, payload, this.server.revision(section));
        if (!result.ok) conflict = true;
        else this.revisions.set(section, result.revision);
      }
      if (!conflict) {
        this.snapshot = toSnapshotMap(merged);
        this.pending = false;
        return;
      }
    }
    throw new Error("sync did not converge");
  }
}

test("two devices: create on A, see on B; rate on B, see on A; offline edit queues then syncs", () => {
  const server = new FakeServer();
  const phone = new FakeDevice(server);
  const laptop = new FakeDevice(server);

  // A creates a deck, a textbook chapter and a task, then syncs.
  phone.edit({
    ...phone.data,
    decks: [deck("d1", "Databases")],
    textbooks: [{
      id: "tb1", title: "Normalisation", course: "CS", createdAt: T1,
      chapter: {
        title: "Normalisation", objectives: [], introduction: "Intro",
        sections: [], keyTerms: [], summary: "Sum", reviewQuestions: [],
      },
    }],
    tasks: [task("t1", "Revise normal forms")],
  });
  phone.sync(T1);

  // B signs in fresh and pulls: everything is there.
  laptop.sync(T1);
  assert.equal(laptop.data.decks[0]?.title, "Databases");
  assert.equal(laptop.data.textbooks[0]?.title, "Normalisation");
  assert.equal(laptop.data.tasks[0]?.title, "Revise normal forms");

  // B rates a card (deck changes in place) and syncs; A sees the rating.
  const rated = structuredClone(laptop.data);
  rated.decks[0].cards[0].review = {
    intervalDays: 3, nextReviewAt: T4, ease: 2.5, reps: 1, lapses: 0,
    history: [{ rating: "good", reviewedAt: T2, nextReviewAt: T4, intervalDays: 3 }],
  };
  laptop.edit(rated);
  laptop.sync(T2);
  phone.sync(T2);
  assert.equal(phone.data.decks[0].cards[0].review?.reps, 1, "rating made on B is visible on A");

  // A edits offline: the change is queued (pending), B does not see it
  // yet, and it lands on the next sync without clobbering B's rating.
  phone.edit({ ...phone.data, tasks: [task("t2", "Offline task", T3), ...phone.data.tasks] });
  assert.equal(phone.pending, true);
  laptop.sync(T3);
  assert.equal(laptop.data.tasks.some((item) => item.id === "t2"), false);
  phone.sync(T3);
  assert.equal(phone.pending, false);
  laptop.sync(T3);
  assert.equal(laptop.data.tasks.some((item) => item.id === "t2"), true, "offline edit syncs on reconnect");
  assert.equal(laptop.data.decks[0].cards[0].review?.reps, 1, "B's rating survived A's offline sync");
});

test("two devices editing concurrently: CAS conflict re-merges instead of overwriting", () => {
  const server = new FakeServer();
  const a = new FakeDevice(server, { ...emptyWorkspace(), decks: [deck("d1", "Shared")] });
  a.sync(T1);
  const b = new FakeDevice(server);
  b.sync(T1);

  // Both edit different decks from the same base, then sync in turn.
  a.edit({ ...a.data, decks: [deck("d2", "From A", T2), ...a.data.decks] });
  b.edit({ ...b.data, decks: [deck("d3", "From B", T2), ...b.data.decks] });
  a.sync(T2);
  // B's expected revision for decks is now stale; the fake server
  // rejects a blind push, and B's sync re-merges instead.
  const blind = server.push("decks", { items: [] }, 1);
  assert.equal(blind.ok, false, "stale-revision push is rejected");
  b.sync(T3);
  a.sync(T3);
  const idsA = a.data.decks.map((item) => item.id).sort();
  const idsB = b.data.decks.map((item) => item.id).sort();
  assert.deepEqual(idsA, ["d1", "d2", "d3"], "neither concurrent deck was lost");
  assert.deepEqual(idsA, idsB, "devices converge");

  // Same deck, both rename: later stamp wins on both devices.
  a.edit({ ...a.data, decks: a.data.decks.map((item) => item.id === "d1" ? { ...item, title: "A name" } : item) });
  b.edit({ ...b.data, decks: b.data.decks.map((item) => item.id === "d1" ? { ...item, title: "B name" } : item) });
  a.sync(T3);
  b.sync(T4);
  a.sync(T4);
  assert.equal(a.data.decks.find((item) => item.id === "d1")?.title, "B name");
  assert.equal(b.data.decks.find((item) => item.id === "d1")?.title, "B name");

  // Deletion on A removes it on B too.
  a.edit({ ...a.data, decks: a.data.decks.filter((item) => item.id !== "d2") });
  a.sync(T4);
  b.sync(T4);
  assert.equal(b.data.decks.some((item) => item.id === "d2"), false, "deletion syncs");
});

test("public copy describes synced workspace, pinned PDFs stay per-device", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const surfaces: Record<string, string> = {
    help: read("../app/help/page.tsx"),
    privacy: read("../app/privacy/page.tsx"),
    terms: read("../app/terms/page.tsx"),
    welcome: read("../app/welcome/page.tsx"),
    assistant: read("../components/study-assistant.tsx"),
    flashcards: read("../components/flashcard-study.tsx"),
    pdf: read("../components/pdf-study-set.tsx"),
    dashboard: read("../components/dashboard-overview.tsx"),
    settings: read("../components/workspace-section.tsx"),
  };
  for (const [name, copy] of Object.entries(surfaces)) {
    assert.doesNotMatch(copy, /browser[- ]only/i, `${name} must not claim browser-only storage`);
    assert.doesNotMatch(copy, /do(?:es)? not sync/i, `${name} must not claim no sync`);
    assert.doesNotMatch(copy, /not synced to other devices/i, `${name} must not claim no sync`);
  }
  assert.match(surfaces.privacy, /syncs between devices/);
  assert.match(surfaces.privacy, /pin[\s\S]*offline reading[\s\S]*stay on the device/);
  assert.match(surfaces.privacy, /Deleting your account is permanent[\s\S]*deletes your profile, synced workspace/);
  assert.match(surfaces.help, /Deleting an item deletes it on your other/);
  assert.match(surfaces.settings, /Delete synced study workspace/);
});


test("sync schema version: legacy payloads are v1, malformed versions fall back", () => {
  // v2: documentMeta canonical markdown + chat photo attachments.
  assert.equal(CURRENT_SYNC_SCHEMA_VERSION, 7); // v7: consentEpoch + explicit-null clears (v6: Stage 4 fields, v5: guideState, v4: agentMemory/agentAudit)
  assert.equal(syncVersionOf({ items: [] }), 1, "pre-versioning payload");
  assert.equal(syncVersionOf({ schemaVersion: 3 }), 3);
  assert.equal(syncVersionOf({ schemaVersion: 0 }), 1);
  assert.equal(syncVersionOf({ schemaVersion: 1.5 }), 1);
  assert.equal(syncVersionOf({ schemaVersion: "2" }), 1);
  assert.equal(syncVersionOf(null), 1);
  assert.equal(syncVersionOf(2), 2, "bare column value");
  assert.equal(isNewerSyncVersion(CURRENT_SYNC_SCHEMA_VERSION + 1), true);
  assert.equal(isNewerSyncVersion(CURRENT_SYNC_SCHEMA_VERSION), false);
  assert.equal(isNewerSyncVersion(1), false);
});

test("sync schema version: normalize preserves, merge upgrades older, keeps newer", () => {
  const legacy = normalizePayload("decks", { items: [deck("d1", "Old")] });
  assert.equal(legacy.schemaVersion, 1);
  const newer = normalizePayload("decks", { schemaVersion: 4, items: [deck("d2", "New")] });
  assert.equal(newer.schemaVersion, 4, "version survives normalisation for the provider check");
  const merged = mergeSection("decks", { items: [deck("d1", "Old")] }, { items: [] });
  assert.equal(merged.schemaVersion, CURRENT_SYNC_SCHEMA_VERSION);
  // Pure merge preserves the newer claim; the provider is what
  // refuses to merge/push such a section at all.
  assert.equal(mergeSection("decks", merged, newer).schemaVersion, CURRENT_SYNC_SCHEMA_VERSION);
  const value = mergeSection("programme", { value: "a" }, { schemaVersion: CURRENT_SYNC_SCHEMA_VERSION + 1, value: "b" });
  assert.equal(value.schemaVersion, CURRENT_SYNC_SCHEMA_VERSION + 1);
});

test("sync schema version: newer sections partition read-only, rest writable", () => {
  const { readOnly, writable } = partitionSectionsByVersion({
    decks: CURRENT_SYNC_SCHEMA_VERSION + 1,
    chats: 1,
  });
  assert.deepEqual(readOnly, ["decks"]);
  assert.ok(writable.includes("chats"));
  assert.ok(writable.includes("tasks"), "unknown version stays writable");
  assert.equal(readOnly.length + writable.length, WORKSPACE_SECTIONS.length);
  assert.deepEqual(partitionSectionsByVersion({}).readOnly, []);
});
