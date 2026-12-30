import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DELETE_CONFIRMATION_PHRASE,
  GROUP_RESOURCE_BUCKET,
  RECENT_AUTH_WINDOW_MS,
  TEXTBOOK_BUCKET,
  buildAccountExport,
  chunk,
  expectedDeleteConfirmation,
  hasRecentAuth,
  isDeleteConfirmed,
  isOwnStoragePath,
  latestAuthTimestampMs,
  normalizeStorageObjects,
} from "./account-data";

test("typed confirmation is the account email, case-insensitive, trimmed", () => {
  assert.equal(expectedDeleteConfirmation("student@example.com"), "student@example.com");
  assert.equal(isDeleteConfirmed("student@example.com", "student@example.com"), true);
  assert.equal(isDeleteConfirmed("  Student@Example.COM ", "student@example.com"), true);
  assert.equal(isDeleteConfirmed("student@example.co", "student@example.com"), false);
  assert.equal(isDeleteConfirmed("", "student@example.com"), false);
  assert.equal(isDeleteConfirmed(undefined, "student@example.com"), false);
  assert.equal(isDeleteConfirmed(null, "student@example.com"), false);
  assert.equal(isDeleteConfirmed(42, "student@example.com"), false);
});

test("accounts without an email confirm with the fixed phrase", () => {
  assert.equal(expectedDeleteConfirmation(null), DELETE_CONFIRMATION_PHRASE);
  assert.equal(expectedDeleteConfirmation("  "), DELETE_CONFIRMATION_PHRASE);
  assert.equal(isDeleteConfirmed("delete my account", null), true);
  assert.equal(isDeleteConfirmed("DELETE", null), false);
});

test("recent auth uses the newest amr timestamp or last sign-in", () => {
  const now = Date.parse("2026-12-26T12:00:00Z");
  const secondsAgo = (seconds: number) => Math.floor(now / 1000) - seconds;
  assert.equal(
    latestAuthTimestampMs({ amr: [{ method: "password", timestamp: secondsAgo(60) }] }),
    now - 60_000,
  );
  // MFA verification after an older password sign-in counts.
  assert.equal(hasRecentAuth({
    amr: [
      { method: "password", timestamp: secondsAgo(86_400) },
      { method: "totp", timestamp: secondsAgo(120) },
    ],
  }, now), true);
  // A day-old sign-in with only silent refreshes since is not recent.
  assert.equal(hasRecentAuth({
    amr: [{ method: "password", timestamp: secondsAgo(86_400) }],
    lastSignInAt: new Date(now - 86_400_000).toISOString(),
  }, now), false);
  // Boundary: exactly at the window edge still counts, beyond it does not.
  assert.equal(hasRecentAuth({ lastSignInAt: new Date(now - RECENT_AUTH_WINDOW_MS).toISOString() }, now), true);
  assert.equal(hasRecentAuth({ lastSignInAt: new Date(now - RECENT_AUTH_WINDOW_MS - 1000).toISOString() }, now), false);
});

test("recent auth fails closed with no usable timestamp", () => {
  const now = Date.parse("2026-12-26T12:00:00Z");
  assert.equal(latestAuthTimestampMs({}), null);
  assert.equal(hasRecentAuth({}, now), false);
  // String-form amr carries no timestamps and must not pass.
  assert.equal(hasRecentAuth({ amr: ["password", "otp"] }, now), false);
  assert.equal(hasRecentAuth({ amr: [{ method: "password", timestamp: "soon" }] }, now), false);
  assert.equal(hasRecentAuth({ lastSignInAt: "not a date" }, now), false);
  // Small clock skew is fine; a far-future timestamp is not proof.
  assert.equal(hasRecentAuth({ lastSignInAt: new Date(now + 60_000).toISOString() }, now), true);
  assert.equal(hasRecentAuth({ lastSignInAt: new Date(now + 3_600_000).toISOString() }, now), false);
});

test("storage path ownership mirrors the bucket folder rules", () => {
  const uid = "11111111-1111-1111-1111-111111111111";
  const other = "22222222-2222-2222-2222-222222222222";
  const group = "33333333-3333-3333-3333-333333333333";
  assert.equal(isOwnStoragePath(TEXTBOOK_BUCKET, `${uid}/book.pdf`, uid), true);
  assert.equal(isOwnStoragePath(TEXTBOOK_BUCKET, `${other}/book.pdf`, uid), false);
  assert.equal(isOwnStoragePath(TEXTBOOK_BUCKET, `${uid}`, uid), false);
  assert.equal(isOwnStoragePath(GROUP_RESOURCE_BUCKET, `${group}/${uid}/notes.pdf`, uid), true);
  assert.equal(isOwnStoragePath(GROUP_RESOURCE_BUCKET, `${group}/${other}/notes.pdf`, uid), false);
  assert.equal(isOwnStoragePath(GROUP_RESOURCE_BUCKET, `${uid}/notes.pdf`, uid), false);
  assert.equal(isOwnStoragePath("some-other-bucket", `${uid}/book.pdf`, uid), false);
  assert.equal(isOwnStoragePath(TEXTBOOK_BUCKET, `${uid}/../${other}/book.pdf`, uid), false);
  assert.equal(isOwnStoragePath(TEXTBOOK_BUCKET, "", uid), false);
});

test("storage objects are deduped, placeholders dropped, sorted", () => {
  const objects = normalizeStorageObjects([
    { bucket: TEXTBOOK_BUCKET, path: "u/b.pdf", sizeBytes: 2, createdAt: null, updatedAt: null },
    { bucket: TEXTBOOK_BUCKET, path: "u/b.pdf", sizeBytes: 2, createdAt: null, updatedAt: null },
    { bucket: TEXTBOOK_BUCKET, path: "u/.emptyFolderPlaceholder", sizeBytes: 0, createdAt: null, updatedAt: null },
    { bucket: GROUP_RESOURCE_BUCKET, path: "g/u/a.pdf", sizeBytes: 1, createdAt: null, updatedAt: null },
  ]);
  assert.deepEqual(objects.map((object) => object.path), ["g/u/a.pdf", "u/b.pdf"]);
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([], 100), []);
});

test("export shape carries profile, workspace, documents and memberships", () => {
  const exported = buildAccountExport({
    exportedAt: "2026-12-26T12:00:00.000Z",
    account: {
      id: "user-1",
      email: "student@example.com",
      displayName: "Student",
      createdAt: "2026-01-01T00:00:00Z",
      lastSignInAt: "2026-12-26T11:00:00Z",
      signInProviders: ["email"],
    },
    workspaceSections: [
      { section: "decks", data: { items: [{ id: "d1" }] }, revision: 3, updatedAt: "2026-12-26T10:00:00Z" },
    ],
    academicRecords: { terms: [{ label: "Level 300" }], goals: [] },
    documents: [
      { bucket: TEXTBOOK_BUCKET, path: "user-1/biology.pdf", sizeBytes: 123, createdAt: null, updatedAt: null },
    ],
    groupMemberships: [
      { groupId: "g1", groupName: "Bio crew", role: "admin", joinedAt: "2026-02-01T00:00:00Z", isCreator: true },
    ],
  });
  assert.equal(exported.format, "colosseum-account-export");
  assert.equal(exported.version, 1);
  assert.equal(exported.account.email, "student@example.com");
  assert.equal(exported.workspaceSections[0].section, "decks");
  assert.equal(exported.documents[0].name, "biology.pdf");
  assert.equal(exported.documents[0].sizeBytes, 123);
  assert.equal(exported.groupMemberships[0].isCreator, true);
  // The export must be honest that file contents are not embedded.
  assert.match(exported.notes.join(" "), /does not embed the file contents/);
  assert.equal("warnings" in exported, false);
  const withWarnings = buildAccountExport({
    exportedAt: "2026-12-26T12:00:00.000Z",
    account: exported.account,
    workspaceSections: [],
    academicRecords: { terms: [], goals: [] },
    documents: [],
    groupMemberships: [],
    warnings: ["partial file list"],
  });
  assert.deepEqual(withWarnings.warnings, ["partial file list"]);
});

const migration = readFileSync(
  new URL("../../supabase/migrations/0020_account_deletion.sql", import.meta.url),
  "utf8",
);

test("migration: deletion RPC is auth.uid()-only and security definer", () => {
  assert.match(migration, /create or replace function public\.delete_own_account\(\)/);
  assert.match(migration, /v_user uuid := \(select auth\.uid\(\)\)/);
  assert.match(migration, /security definer\s+set search_path = ''/);
  // No parameter can aim the RPC at another user.
  assert.doesNotMatch(migration, /delete_own_account\(p_/);
  assert.match(migration, /revoke all on function public\.delete_own_account\(\) from public, anon;/);
  assert.match(migration, /grant execute on function public\.delete_own_account\(\) to authenticated;/);
  assert.match(migration, /revoke all on function public\.list_own_storage_objects\(\) from public, anon;/);
  assert.match(migration, /grant execute on function public\.list_own_storage_objects\(\) to authenticated;/);
});

test("migration: owned groups transfer oldest-admin-first, solo groups delete", () => {
  assert.match(migration, /order by \(gm\.role = 'admin'\) desc, gm\.joined_at asc, gm\.user_id asc/);
  assert.match(migration, /set created_by = v_successor/);
  assert.match(migration, /delete from public\.study_groups sg where sg\.id = v_group\.id;/);
  // Sole-admin (non-creator) groups get a promoted successor too.
  assert.match(migration, /sg\.created_by <> v_user/);
});

test("migration: every non-cascading profile reference is resolved before auth delete", () => {
  const authDelete = migration.indexOf("delete from auth.users");
  assert.ok(authDelete > 0);
  for (const statement of [
    "update public.courses c",
    "delete from public.messages m where m.sender_id = v_user;",
    "delete from public.resources r where r.uploader_id = v_user;",
    "delete from public.group_invites gi where gi.created_by = v_user;",
    "delete from public.flashcard_decks d where d.owner_id = v_user;",
    "delete from public.quizzes q where q.owner_id = v_user;",
    "delete from public.documents doc where doc.owner_id = v_user;",
  ]) {
    const index = migration.indexOf(statement);
    assert.ok(index > 0 && index < authDelete, `${statement} must run before the auth delete`);
  }
  // Remaining-reference guard rolls back instead of a raw FK failure.
  assert.match(migration, /Account deletion blocked by remaining references/);
  // Storage rows are never deleted directly in SQL.
  assert.doesNotMatch(migration, /delete from storage\.objects/);
});

test("migration: storage listing is scoped to the caller's folders", () => {
  assert.match(migration, /o\.bucket_id = 'colosseum-textbooks'/);
  assert.match(migration, /\(storage\.foldername\(o\.name\)\)\[1\] = \(select auth\.uid\(\)\)::text/);
  assert.match(migration, /o\.bucket_id = 'colosseum-resources'/);
  assert.match(migration, /\(storage\.foldername\(o\.name\)\)\[2\] = \(select auth\.uid\(\)\)::text/);
});

test("copy no longer claims deletion is email-only", () => {
  for (const file of [
    "../app/privacy/page.tsx",
    "../app/help/page.tsx",
    "../app/terms/page.tsx",
    "../app/welcome/page.tsx",
  ]) {
    const copy = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(copy, /no self-serve|does not currently provide a self-serve/i, file);
    assert.match(copy, /Settings/, file);
  }
});

import {
  classifyAccountRpcError,
  parseDeleteSummary,
  remainingStorageObjects,
} from "./account-data";

test("RPC error classification separates migration, MFA and sole owner", () => {
  assert.equal(classifyAccountRpcError({ code: "PGRST202", message: "x" }), "missing_migration");
  assert.equal(classifyAccountRpcError({ code: "42883", message: "x" }), "missing_migration");
  assert.equal(
    classifyAccountRpcError({ message: "Could not find the function public.account_deletion_preflight in the schema cache" }),
    "missing_migration",
  );
  assert.equal(
    classifyAccountRpcError({ code: "42501", message: "MFA verification required" }),
    "mfa_required",
  );
  assert.equal(
    classifyAccountRpcError({ code: "P0001", message: "Transfer platform ownership to another account before deleting yours" }),
    "sole_platform_owner",
  );
  // An unrelated error merely naming a function is not a missing migration.
  assert.equal(
    classifyAccountRpcError({ code: "23505", message: "duplicate key in delete_own_account audit" }),
    "failed",
  );
  assert.equal(classifyAccountRpcError(null), "failed");
});

test("delete summary parsing is idempotent-retry aware", () => {
  assert.deepEqual(parseDeleteSummary({ deleted: true, already_deleted: false }),
    { deleted: true, alreadyDeleted: false });
  assert.deepEqual(parseDeleteSummary({ deleted: false, already_deleted: true }),
    { deleted: false, alreadyDeleted: true });
  assert.deepEqual(parseDeleteSummary(null), { deleted: false, alreadyDeleted: false });
  assert.deepEqual(parseDeleteSummary([{ deleted: true }]),
    { deleted: true, alreadyDeleted: false });
});

test("remaining storage objects are what the re-list still shows", () => {
  const ref = (bucket: string, path: string) => ({
    bucket, path, sizeBytes: 1, createdAt: null, updatedAt: null,
  });
  const targeted = [ref("b1", "u/a.pdf"), ref("b1", "u/b.pdf"), ref("b2", "g/u/c.pdf")];
  assert.deepEqual(remainingStorageObjects(targeted, []), []);
  assert.deepEqual(
    remainingStorageObjects(targeted, [ref("b1", "u/b.pdf"), ref("b9", "other")]),
    [ref("b1", "u/b.pdf")],
  );
  // Duplicates in the target list collapse; placeholders never count.
  assert.deepEqual(
    remainingStorageObjects(
      [ref("b1", "u/a.pdf"), ref("b1", "u/a.pdf"), ref("b1", "u/.emptyFolderPlaceholder")],
      [ref("b1", "u/a.pdf"), ref("b1", "u/.emptyFolderPlaceholder")],
    ),
    [ref("b1", "u/a.pdf")],
  );
});

/* Stage 3: deletion partial-failure retry semantics */

import { runAccountDeletion, type StorageObjectRef } from "./account-data";

function fakeStorage(initial: string[]) {
  const present = new Set(initial);
  const removeCalls: string[][] = [];
  let failPaths = new Set<string>();
  return {
    present,
    removeCalls,
    failNext(paths: string[]) { failPaths = new Set(paths); },
    listAll: async () => ({
      ok: true as const,
      objects: [...present].map((path): StorageObjectRef => ({
        bucket: TEXTBOOK_BUCKET, path, sizeBytes: 1, createdAt: null, updatedAt: null,
      })),
    }),
    removeBatch: async (_bucket: string, paths: string[]) => {
      removeCalls.push([...paths]);
      if (paths.some((path) => failPaths.has(path))) {
        failPaths = new Set();
        return { removed: 0, failed: true };
      }
      let removed = 0;
      for (const path of paths) if (present.delete(path)) removed += 1;
      return { removed, failed: false };
    },
  };
}

test("deletion: partial storage failure keeps the account, retry targets only what remains", async () => {
  const storage = fakeStorage(["u/a.pdf", "u/b.pdf"]);
  let deleteCalls = 0;
  const deps = {
    listAll: storage.listAll,
    removeBatch: storage.removeBatch,
    batchSize: 1,
    deleteAccount: async () => {
      deleteCalls += 1;
      return { ok: true as const, summary: [{ deleted: true, already_deleted: false }] };
    },
  };
  storage.failNext(["u/b.pdf"]);
  const first = await runAccountDeletion(deps);
  assert.equal(first.kind, "storage_remove_failed");
  if (first.kind === "storage_remove_failed") {
    assert.equal(first.storageRemaining, 1);
  }
  assert.equal(deleteCalls, 0); // RPC never called while files remain

  const retry = await runAccountDeletion(deps);
  assert.equal(retry.kind, "deleted");
  assert.equal(deleteCalls, 1);
  // Retry only re-targeted the remaining file, not the removed one.
  assert.deepEqual(storage.removeCalls.at(-1), ["u/b.pdf"]);
});

test("deletion: DB failure after files are gone retries straight to the RPC", async () => {
  const storage = fakeStorage(["u/a.pdf"]);
  let attempts = 0;
  const deps = {
    listAll: storage.listAll,
    removeBatch: storage.removeBatch,
    deleteAccount: async () => {
      attempts += 1;
      return attempts === 1
        ? { ok: false as const, kind: "failed" as const }
        : { ok: true as const, summary: [{ deleted: true, already_deleted: false }] };
    },
  };
  const first = await runAccountDeletion(deps);
  assert.equal(first.kind, "delete_failed");
  const retry = await runAccountDeletion(deps);
  assert.equal(retry.kind, "deleted");
  if (retry.kind === "deleted") assert.equal(retry.storageRemoved, 0);
});

test("deletion: lost success response retries into already_deleted", async () => {
  const storage = fakeStorage([]);
  const outcome = await runAccountDeletion({
    listAll: storage.listAll,
    removeBatch: storage.removeBatch,
    deleteAccount: async () => ({
      ok: true as const,
      summary: [{ deleted: true, already_deleted: true }],
    }),
  });
  assert.equal(outcome.kind, "deleted");
  if (outcome.kind === "deleted") assert.equal(outcome.alreadyDeleted, true);
});

test("deletion: listing failure removes nothing and never calls the RPC", async () => {
  let removeCalls = 0;
  let deleteCalls = 0;
  const outcome = await runAccountDeletion({
    listAll: async () => ({ ok: false as const, kind: "failed" as const }),
    removeBatch: async () => { removeCalls += 1; return { removed: 0, failed: false }; },
    deleteAccount: async () => { deleteCalls += 1; return { ok: true as const, summary: [] }; },
  });
  assert.equal(outcome.kind, "list_failed");
  assert.equal(removeCalls, 0);
  assert.equal(deleteCalls, 0);
});

test("deletion: unverifiable removal (re-list fails) keeps the account", async () => {
  const storage = fakeStorage(["u/a.pdf"]);
  let lists = 0;
  let deleteCalls = 0;
  const outcome = await runAccountDeletion({
    listAll: async () => {
      lists += 1;
      return lists === 1 ? storage.listAll() : { ok: false as const, kind: "failed" as const };
    },
    removeBatch: storage.removeBatch,
    deleteAccount: async () => { deleteCalls += 1; return { ok: true as const, summary: [] }; },
  });
  assert.equal(outcome.kind, "storage_verify_failed");
  assert.equal(deleteCalls, 0);
});
