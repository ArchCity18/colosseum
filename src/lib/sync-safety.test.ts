import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  emptyWorkspace,
  exportWorkspaceRecovery,
  parseWorkspaceDataWithReport,
  readWorkspace,
  setActiveWorkspaceUser,
  workspaceCorruption,
  workspaceRecovery,
  writeWorkspace,
  type WorkspaceData,
} from "./local-workspace";
import {
  MAX_CLOCK_SKEW_MS,
  TOMBSTONE_RETENTION_MS,
  assessMassDeletion,
  clampStampMs,
  mergeSection,
  mergeSectionMaps,
  nextStampMs,
  sanitizePersistedSyncState,
  sectionSizeReport,
  serverOffsetFrom,
  splitWorkspace,
  stampChanges,
  syncStateKeyFor,
  toSnapshotMap,
  type SectionPayload,
} from "./workspace-sync";

const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const T1 = "2026-12-20T10:00:00.000Z";
const T2 = "2026-12-20T11:00:00.000Z";

function deck(id: string, title = id) {
  return {
    id, title, course: "CS",
    cards: [{ id: `${id}-c1`, front: "q", back: "a" }],
    createdAt: T1,
  };
}
function workspaceWithDecks(count: number): WorkspaceData {
  return {
    ...emptyWorkspace(),
    decks: Array.from({ length: count }, (_, i) => deck(`d${i + 1}`)),
  };
}

test("mass-deletion guard: collapsed local copy mints no tombstones", () => {
  const before = workspaceWithDecks(20);
  const snapshot = toSnapshotMap(splitWorkspace(before));
  // Corrupt local copy parses back to an empty workspace.
  const collapsed = emptyWorkspace();
  assert.deepEqual(assessMassDeletion(snapshot, collapsed), [
    { section: "decks", previous: 20, removed: 20 },
  ]);
  const stamped = stampChanges(snapshot, collapsed, T2);
  assert.deepEqual(
    stamped.decks?.tombstones, {},
    "no tombstones: the account copy cannot be wiped by corruption",
  );
  // Union merge with the account copy restores every deck.
  const account = splitWorkspace(before).decks as SectionPayload;
  const merged = mergeSection("decks", stamped.decks, account, NOW);
  assert.equal((merged.items as unknown[]).length, 20, "restore by union merge");

  // Explicit confirmation authorises the same deletion.
  const confirmed = stampChanges(snapshot, collapsed, T2, { allowMassDeletion: true });
  assert.equal(Object.keys(confirmed.decks?.tombstones ?? {}).length, 20);

  // Ordinary deletions below the thresholds still tombstone.
  const oneLess = { ...before, decks: before.decks.slice(1) };
  assert.deepEqual(assessMassDeletion(snapshot, oneLess), []);
  const stampedOne = stampChanges(snapshot, oneLess, T2);
  assert.equal(stampedOne.decks?.tombstones?.d1, T2);
  // Small workspaces are exempt: deleting 3 of 4 decks is a choice,
  // not corruption evidence.
  const small = toSnapshotMap(splitWorkspace(workspaceWithDecks(4)));
  assert.deepEqual(assessMassDeletion(small, emptyWorkspace()), []);
});

test("mass-deletion guard: corrupt settings reset does not overwrite real settings", () => {
  const custom = {
    schemeId: "ghana-4.0", scaleMax: 4, repeatPolicy: "latest_only",
    targetCgpa: 3.6, currentSemester: "L300 S1",
  } as WorkspaceData["academicSettings"];
  const snapshot = toSnapshotMap(splitWorkspace({ ...emptyWorkspace(), academicSettings: custom }));
  snapshot.academicSettings = { value: custom, valueUpdatedAt: T1 };
  const stamped = stampChanges(snapshot, emptyWorkspace(), T2);
  assert.deepEqual(stamped.academicSettings?.value, custom, "default reset held back");
  assert.equal(stamped.academicSettings?.valueUpdatedAt, T1);
});

test("clock skew: future stamps clamp on first contact and cannot win forever", () => {
  const future = "2030-01-01T00:00:00.000Z";
  const fastDevice: SectionPayload = {
    items: [deck("d1", "Fast clock title")], meta: { d1: future }, tombstones: {},
  };
  // First contact (server push under 0027, or a sane device merging)
  // rewrites the future stamp clamped to now + skew. That rewritten
  // stamp is what travels from then on -- the poison does not.
  const clamped = mergeSection("decks", fastDevice, { items: [], meta: {}, tombstones: {} }, NOW);
  assert.equal(clamped.meta?.d1, new Date(NOW + MAX_CLOCK_SKEW_MS).toISOString());
  // A sane edit after the skew window beats the clamped stamp, in
  // both merge orders, deterministically.
  const saneEdit: SectionPayload = {
    items: [deck("d1", "Sane edit")],
    meta: { d1: new Date(NOW + MAX_CLOCK_SKEW_MS + 60_000).toISOString() },
    tombstones: {},
  };
  const later = NOW + MAX_CLOCK_SKEW_MS + 120_000;
  for (const merged of [
    mergeSection("decks", clamped, saneEdit, later),
    mergeSection("decks", saneEdit, clamped, later),
  ]) {
    assert.equal((merged.items as { title: string }[])[0].title, "Sane edit");
  }
  // Future tombstone, once clamped, no longer deletes forever: an
  // edit after the window resurrects.
  const clampedTombstone = mergeSection(
    "decks", { items: [], meta: {}, tombstones: { d1: future } },
    { items: [], meta: {}, tombstones: {} }, NOW,
  );
  const resurrected = mergeSection("decks", saneEdit, clampedTombstone, later);
  assert.equal((resurrected.items as unknown[]).length, 1);
  // Settings values clamp the same way.
  const clampedValue = mergeSection(
    "assistantStudyMode",
    { value: "try-first", valueUpdatedAt: future }, {}, NOW,
  );
  const valueMerged = mergeSection(
    "assistantStudyMode", clampedValue,
    { value: "normal", valueUpdatedAt: new Date(NOW + MAX_CLOCK_SKEW_MS + 60_000).toISOString() },
    later,
  );
  assert.equal(valueMerged.value, "normal");
  assert.equal(clampStampMs(NOW + 10 * MAX_CLOCK_SKEW_MS, NOW), NOW + MAX_CLOCK_SKEW_MS);
});

test("hybrid clock: monotonic, server-corrected, poisoned last stamp abandoned", () => {
  assert.equal(nextStampMs(NOW, 0, 0), NOW);
  assert.equal(nextStampMs(NOW, 0, NOW), NOW + 1, "never goes backwards");
  assert.equal(nextStampMs(NOW, -3_600_000, 0), NOW - 3_600_000, "fast device corrected down");
  const poisoned = Date.parse("2030-01-01T00:00:00.000Z");
  assert.equal(nextStampMs(NOW, 0, poisoned), NOW, "poisoned last stamp does not pin the clock");
  assert.equal(serverOffsetFrom(new Date(NOW).toISOString(), NOW - 5_000), 5_000);
  assert.equal(serverOffsetFrom("junk", NOW), null);
  assert.equal(serverOffsetFrom(undefined, NOW), null);
});

test("tombstone GC: pruned past the 180-day horizon, kept inside it", () => {
  const old = new Date(NOW - TOMBSTONE_RETENTION_MS - 86_400_000).toISOString();
  const recent = new Date(NOW - 86_400_000).toISOString();
  const a: SectionPayload = { items: [], meta: {}, tombstones: { gone: old, fresh: recent } };
  const b: SectionPayload = { items: [], meta: {}, tombstones: { gone: old } };
  const merged = mergeSection("decks", a, b, NOW);
  assert.equal(merged.tombstones?.gone, undefined, "past-horizon tombstone pruned on both sides");
  assert.equal(merged.tombstones?.fresh, recent, "inside-horizon tombstone kept");
  // A device returning after the horizon with the item resurrects it:
  // the documented trade-off of bounding tombstone growth.
  const returning: SectionPayload = { items: [deck("gone")], meta: { gone: T1 }, tombstones: {} };
  const resurrected = mergeSection("decks", returning, a, NOW);
  assert.equal((resurrected.items as unknown[]).length, 1);
  // Inside the horizon the same return stays deleted.
  const insideHorizon = mergeSection(
    "decks", returning,
    { items: [], meta: {}, tombstones: { gone: recent } }, NOW,
  );
  assert.equal((insideHorizon.items as unknown[]).length, 0);
});

test("concurrent edits converge deterministically, including exact ties", () => {
  const a: SectionPayload = {
    items: [deck("d1", "A title"), deck("d2", "Only A")],
    meta: { d1: T2, d2: T2 }, tombstones: {},
  };
  const b: SectionPayload = {
    items: [deck("d1", "B title"), deck("d3", "Only B")],
    meta: { d1: T2, d3: T2 }, tombstones: {},
  };
  const ab = mergeSection("decks", a, b, NOW);
  const ba = mergeSection("decks", b, a, NOW);
  assert.deepEqual(ab, ba, "same pair, either order, identical result");
  assert.deepEqual(
    (ab.items as { id: string }[]).map((item) => item.id).sort(),
    ["d1", "d2", "d3"],
  );
  // Idempotent: merging the result with either side changes nothing.
  assert.deepEqual(mergeSection("decks", ab, a, NOW), ab);
  assert.deepEqual(mergeSection("decks", ab, b, NOW), ab);
});

test("section size report warns before the 8 MiB ceiling", () => {
  const big = { value: "x".repeat(7 * 1024 * 1024) };
  const over = { value: "x".repeat(9 * 1024 * 1024) };
  const report = sectionSizeReport({
    documentMeta: { items: [], meta: {}, tombstones: {} },
    agentMemory: big,
    programme: over,
  });
  assert.equal(report[0].section, "programme");
  assert.equal(report[0].level, "over");
  assert.equal(report.find((entry) => entry.section === "agentMemory")?.level, "warn");
  assert.equal(report.find((entry) => entry.section === "documentMeta")?.level, "ok");
});

test("persisted sync state: corrupt queue degrades safely, queue survives reload", () => {
  assert.equal(sanitizePersistedSyncState("junk"), null);
  assert.equal(sanitizePersistedSyncState(null), null);
  const restored = sanitizePersistedSyncState({
    pending: true,
    dirty: ["decks", "not-a-section", "decks"],
    revisions: { decks: 3, tasks: -1, quizzes: 1.5 },
    snapshot: {
      decks: {
        itemHashes: { d1: "abc123" },
        meta: { d1: T1, bad: "not-a-date" },
        tombstones: { d0: T2 },
      },
    },
    lastSyncedAt: T2,
    readOnly: ["chats"],
    quarantined: ["decks"],
    serverOffsetMs: -60_000,
    lastStampMs: NOW,
  });
  assert.deepEqual(restored?.dirty, ["decks"], "dirty queue survives, deduplicated");
  assert.deepEqual(restored?.revisions, { decks: 3 }, "invalid revisions dropped");
  assert.equal(restored?.snapshot.decks?.itemHashes?.d1, "abc123");
  assert.equal(restored?.snapshot.decks?.meta?.bad, undefined, "invalid stamps dropped");
  assert.deepEqual(restored?.quarantined, ["decks"]);
  assert.equal(restored?.serverOffsetMs, -60_000);
  // Old-shape state (pre-Stage-4) defaults the new fields.
  const legacy = sanitizePersistedSyncState({ pending: false, dirty: [], revisions: {}, snapshot: {} });
  assert.deepEqual(legacy?.quarantined, []);
  assert.equal(legacy?.serverOffsetMs, 0);
});

test("account switching isolation: per-account keys, no shared state", () => {
  assert.notEqual(syncStateKeyFor("user-a"), syncStateKeyFor("user-b"));
  const store = new Map<string, string>();
  (globalThis as Record<string, unknown>).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
    dispatchEvent: () => true,
  };
  try {
    setActiveWorkspaceUser("user-a");
    writeWorkspace(workspaceWithDecks(3));
    assert.equal(readWorkspace().decks.length, 3);
    setActiveWorkspaceUser("user-b");
    assert.equal(readWorkspace().decks.length, 0, "B never sees A's workspace");
    writeWorkspace(workspaceWithDecks(1));
    setActiveWorkspaceUser("user-a");
    assert.equal(readWorkspace().decks.length, 3, "A's copy intact after B wrote");
    // Corruption in B's copy does not touch A.
    store.set("colosseum.local-workspace.v2.user-b", "{corrupt");
    setActiveWorkspaceUser("user-b");
    assert.equal(readWorkspace().decks.length, 0);
    assert.ok(workspaceCorruption("user-b"), "B corruption quarantined");
    assert.equal(workspaceCorruption("user-a"), null, "A unaffected");
    setActiveWorkspaceUser("user-a");
    assert.equal(readWorkspace().decks.length, 3);
  } finally {
    setActiveWorkspaceUser(null);
    delete (globalThis as Record<string, unknown>).window;
  }
});

test("corrupt local workspace: quarantined exactly, exportable, restorable", () => {
  const store = new Map<string, string>();
  (globalThis as Record<string, unknown>).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
    dispatchEvent: () => true,
  };
  try {
    setActiveWorkspaceUser("corrupt-user");
    const corruptRaw = '{"decks":[{"id":"d1"';
    store.set("colosseum.local-workspace.v2.corrupt-user", corruptRaw);
    assert.equal(readWorkspace().decks.length, 0, "collapsed read, no crash");
    const corruption = workspaceCorruption("corrupt-user");
    assert.ok(corruption?.active, "active corruption blocks pushes");
    const exported = exportWorkspaceRecovery("corrupt-user");
    assert.ok(exported);
    const envelope = JSON.parse(exported.content) as { rawWorkspace: string; truncated: boolean };
    assert.equal(envelope.rawWorkspace, corruptRaw, "exact bytes preserved for recovery");
    assert.equal(envelope.truncated, false);
    // Restore merge writes a clean copy: corruption deactivates, the
    // quarantined bytes stay exportable until discarded.
    writeWorkspace(workspaceWithDecks(2));
    assert.equal(readWorkspace().decks.length, 2);
    assert.equal(workspaceCorruption("corrupt-user"), null, "restored copy clears active corruption");
    assert.ok(workspaceRecovery("corrupt-user"), "recovery copy retained for export");
  } finally {
    setActiveWorkspaceUser(null);
    delete (globalThis as Record<string, unknown>).window;
  }
});

test("parse report names invalid sections and dropped items", () => {
  const report = parseWorkspaceDataWithReport({
    decks: "not-a-list",
    tasks: [
      { id: "t1", title: "Read", course: "CS", dueAt: "", completed: false, createdAt: T1 },
      { id: "t2", title: 42 },
    ],
    academicSettings: { schemeId: "made-up" },
  });
  assert.deepEqual(report.invalidSections.sort(), ["academicSettings", "decks"]);
  assert.equal(report.droppedItems.tasks, 1);
  assert.equal(report.data.tasks.length, 1, "valid items survive");
  assert.equal(parseWorkspaceDataWithReport("junk").notAnObject, true);
  assert.deepEqual(parseWorkspaceDataWithReport({}).invalidSections, []);
});

test("interrupted sync: dirty queue + snapshot resume without loss or duplication", () => {
  // Device edits offline, persists queue+snapshot, "crashes" before
  // pushing. On reload the same state must produce the same stamped
  // payload, and pushing it twice (lost response) must converge.
  const before = workspaceWithDecks(2);
  const snapshot = toSnapshotMap(splitWorkspace(before));
  const edited = { ...before, decks: [deck("d3"), ...before.decks] };
  const persisted = sanitizePersistedSyncState(JSON.parse(JSON.stringify({
    pending: true, dirty: ["decks"], revisions: { decks: 1 },
    snapshot, lastSyncedAt: T1, readOnly: [], quarantined: [],
    serverOffsetMs: 0, lastStampMs: NOW,
  })));
  assert.ok(persisted);
  const stampedAfterReload = stampChanges(persisted.snapshot, edited, T2);
  assert.equal(stampedAfterReload.decks?.meta?.d3, T2, "offline edit still stamped after reload");
  assert.deepEqual(stampedAfterReload.decks?.tombstones, {}, "no phantom deletions");
  // Server accepted the push but the response was lost: re-merging
  // the same payload with the server copy is a no-op.
  const serverCopy = stampedAfterReload.decks as SectionPayload;
  const remerged = mergeSectionMaps(stampedAfterReload, { decks: serverCopy }, NOW);
  assert.equal((remerged.decks?.items as unknown[]).length, 3);
  assert.deepEqual(remerged.decks?.tombstones, {});
});

test("migration 0027 pins: RPC-only writes, MFA gate, clamp, server_time", () => {
  const sql = readFileSync(
    new URL("../../supabase/migrations/0027_stage4_sync_safety.sql", import.meta.url),
    "utf8",
  );
  assert.match(sql, /security definer/, "push is definer so direct grants can be revoked");
  assert.match(sql, /public\.mfa_satisfied\(\)/, "definer RPC checks MFA explicitly");
  assert.match(sql, /user_id = target_user/, "every statement scoped to the caller");
  assert.match(sql, /revoke insert, update, delete on table public\.workspace_sections/);
  assert.match(sql, /grant select on table public\.workspace_sections to authenticated/);
  assert.doesNotMatch(sql, /grant [^;]*\b(insert|update|delete)\b[^;]*on table public\.workspace_sections/);
  assert.match(sql, /clamp_workspace_stamps/, "server-side stamp clamping");
  assert.match(sql, /interval '5 minutes'/, "skew window matches the client");
  assert.match(sql, /'server_time', server_time/, "clients can correct their clock");
  assert.match(sql, /p_schema_version > 100/, "absurd version ceiling");
  assert.match(sql, /and revision = p_expected_revision/, "CAS preserved");
  for (const section of ["agentMemory", "agentAudit", "documentMeta", "confidenceLog"]) {
    assert.ok(sql.includes(`'${section}'`), `section ${section} still allowed`);
  }
});

test("provider pins: quarantine, recovery status, account-scoped storage events", () => {
  const provider = readFileSync(
    new URL("../components/workspace-sync-provider.tsx", import.meta.url), "utf8",
  );
  assert.match(provider, /"recovery-needed"/);
  assert.match(provider, /quarantined\.has\(section\)/, "quarantined sections are never pushed");
  assert.match(provider, /assessMassDeletion\(snapshot, localData\)/);
  assert.match(provider, /workspaceCorruption\(userId\)/);
  assert.match(provider, /event\.key === workspaceStorageKeyFor\(userId\)/,
    "storage events filtered to the signed-in account only");
  assert.match(provider, /serverOffsetFrom\(result\?\.server_time/);
  assert.match(provider, /sectionSizeReport\(merged\)/, "sizes surfaced before the ceiling");
  const settings = readFileSync(
    new URL("../components/sync-health-settings.tsx", import.meta.url), "utf8",
  );
  assert.match(settings, /Restore from my account/);
  assert.match(settings, /Download recovery copy/);
  assert.match(settings, /Confirm deletion everywhere/);
  assert.match(settings, /8 MiB/);
});
