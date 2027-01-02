/**
 * Pure helpers for self-serve account export and deletion.
 *
 * Kept free of Supabase/Next imports so the confirmation rule, the
 * recent-auth window, the export shape and the storage-path ownership
 * rules can be unit-tested directly (src/lib/account-data.test.ts).
 * The API route (src/app/api/account/route.ts) is the only caller that
 * touches the database; the SQL half lives in
 * supabase/migrations/0020_account_deletion.sql.
 */

export const ACCOUNT_EXPORT_FORMAT = "colosseum-account-export";
export const ACCOUNT_EXPORT_VERSION = 1;

/** Private buckets that can hold a user's files (migrations 0001/0002). */
export const TEXTBOOK_BUCKET = "colosseum-textbooks";
export const GROUP_RESOURCE_BUCKET = "colosseum-resources";

/**
 * Deletion needs a sign-in no older than this. A long-lived, silently
 * refreshed session (the normal state for a returning student) is not
 * enough proof of identity for an irreversible action, so the API asks
 * the user to sign out and back in first.
 */
export const RECENT_AUTH_WINDOW_MS = 30 * 60 * 1000;

/** Fallback typed confirmation for accounts without an email address. */
export const DELETE_CONFIRMATION_PHRASE = "DELETE MY ACCOUNT";

/**
 * What the user must type to delete: their own account email when they
 * have one (harder to type by accident, and it proves they know which
 * account they are deleting), otherwise a fixed phrase.
 */
export function expectedDeleteConfirmation(email: string | null | undefined): string {
  const trimmed = email?.trim();
  return trimmed ? trimmed : DELETE_CONFIRMATION_PHRASE;
}

export function isDeleteConfirmed(
  typed: unknown,
  email: string | null | undefined,
): boolean {
  if (typeof typed !== "string") return false;
  return typed.trim().toLowerCase() === expectedDeleteConfirmation(email).toLowerCase();
}

export type AmrEntry = { method?: unknown; timestamp?: unknown };

/**
 * Newest authentication timestamp we can prove, in epoch milliseconds.
 *
 * Sources, newest wins:
 * - JWT `amr` entries ({ method, timestamp } in seconds). GoTrue stamps
 *   password/OAuth sign-in and MFA verification here; a silent token
 *   refresh does not move them, which is exactly what we want.
 * - `last_sign_in_at` from the auth user record.
 *
 * String-form amr (RFC 8176, no timestamps) contributes nothing.
 * Returns null when nothing usable is present — callers must treat
 * that as "not recent", never as "recent enough".
 */
export function latestAuthTimestampMs(input: {
  amr?: unknown;
  lastSignInAt?: string | null;
}): number | null {
  let latest: number | null = null;
  if (Array.isArray(input.amr)) {
    for (const entry of input.amr as AmrEntry[]) {
      const seconds = typeof entry?.timestamp === "number" ? entry.timestamp : NaN;
      if (Number.isFinite(seconds) && seconds > 0) {
        latest = Math.max(latest ?? 0, seconds * 1000);
      }
    }
  }
  if (input.lastSignInAt) {
    const parsed = Date.parse(input.lastSignInAt);
    if (Number.isFinite(parsed)) latest = Math.max(latest ?? 0, parsed);
  }
  return latest;
}

export function hasRecentAuth(
  input: { amr?: unknown; lastSignInAt?: string | null },
  nowMs: number,
  windowMs: number = RECENT_AUTH_WINDOW_MS,
): boolean {
  const latest = latestAuthTimestampMs(input);
  if (latest === null) return false;
  // Small clock-skew allowance: a timestamp slightly in the future is a
  // fresh sign-in, not a stale one.
  return nowMs - latest <= windowMs && latest - nowMs <= 5 * 60 * 1000;
}

/**
 * Storage path ownership, mirroring the RLS policies:
 * - textbooks live under `<user-id>/...` (migration 0002)
 * - group resources/attachments live under `<group-id>/<user-id>/...`
 *   (migration 0001, tightened for attachments in 0004)
 *
 * The API re-checks every path it is about to export or delete against
 * this, so a bug in enumeration can never widen deletion to another
 * student's files. The one deliberate exception — clearing a
 * sole-member owned group's whole folder — is handled separately in
 * the route and never goes through this predicate.
 */
export function isOwnStoragePath(bucket: string, path: string, userId: string): boolean {
  if (!userId || !path || path.includes("..")) return false;
  const segments = path.split("/");
  if (bucket === TEXTBOOK_BUCKET) return segments[0] === userId && segments.length > 1;
  if (bucket === GROUP_RESOURCE_BUCKET) return segments[1] === userId && segments.length > 2;
  return false;
}

/** Supabase leaves these behind for otherwise-empty folders. */
export function isPlaceholderPath(path: string): boolean {
  return path.endsWith("/.emptyFolderPlaceholder") || path === ".emptyFolderPlaceholder";
}

export type StorageObjectRef = {
  bucket: string;
  path: string;
  sizeBytes: number | null;
  createdAt: string | null;
  updatedAt: string | null;
};

/** Dedupe by bucket+path, drop placeholders, sort for stable output. */
export function normalizeStorageObjects(objects: StorageObjectRef[]): StorageObjectRef[] {
  const seen = new Map<string, StorageObjectRef>();
  for (const object of objects) {
    if (!object.path || isPlaceholderPath(object.path)) continue;
    const key = `${object.bucket}\n${object.path}`;
    if (!seen.has(key)) seen.set(key, object);
  }
  return [...seen.values()].sort((a, b) =>
    a.bucket === b.bucket ? a.path.localeCompare(b.path) : a.bucket.localeCompare(b.bucket),
  );
}

export function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

export type AccountExportInput = {
  exportedAt: string;
  account: {
    id: string;
    email: string | null;
    displayName: string | null;
    createdAt: string | null;
    lastSignInAt: string | null;
    signInProviders: string[];
  };
  workspaceSections: Array<{
    section: string;
    data: unknown;
    revision: number;
    updatedAt: string | null;
  }>;
  academicRecords: {
    terms: unknown[];
    goals: unknown[];
  };
  documents: StorageObjectRef[];
  groupMemberships: Array<{
    groupId: string;
    groupName: string | null;
    role: string;
    joinedAt: string | null;
    isCreator: boolean;
  }>;
  warnings?: string[];
};

/**
 * The export document. Deliberately explicit about what it does NOT
 * contain (file contents, other members' data, credentials) so nobody
 * mistakes the JSON for a complete backup of their PDFs.
 */
export function buildAccountExport(input: AccountExportInput) {
  return {
    format: ACCOUNT_EXPORT_FORMAT,
    version: ACCOUNT_EXPORT_VERSION,
    exportedAt: input.exportedAt,
    account: input.account,
    workspaceSections: input.workspaceSections,
    academicRecords: input.academicRecords,
    documents: normalizeStorageObjects(input.documents).map((document) => ({
      bucket: document.bucket,
      path: document.path,
      name: document.path.split("/").pop() ?? document.path,
      sizeBytes: document.sizeBytes,
      createdAt: document.createdAt,
      updatedAt: document.updatedAt,
    })),
    groupMemberships: input.groupMemberships,
    notes: [
      "documents lists your stored files (name, path, size); it does not embed the file contents. Download PDFs you want to keep from your library before deleting your account.",
      "Group message history and other members' content are not included; this export covers your account, your synced study workspace, your saved academic records, your stored-file list and your group memberships.",
      "Passwords and sign-in secrets are never exported.",
    ],
    ...(input.warnings?.length ? { warnings: input.warnings } : {}),
  };
}

export type AccountExport = ReturnType<typeof buildAccountExport>;

/**
 * How an account RPC failure should be reported. The distinctions
 * matter for deletion ordering: a missing function means migration
 * 0026 has not run (refuse before removing anything), an MFA failure
 * means the session must step up to aal2, and the sole-platform-owner
 * refusal needs ownership transferred first. Everything else is a
 * retryable failure. Message matching is deliberately narrow so an
 * unrelated error mentioning a function name is not misread as a
 * missing migration.
 */
export type AccountRpcErrorKind =
  | "missing_migration"
  | "mfa_required"
  | "sole_platform_owner"
  | "recent_auth_required"
  | "storage_cleanup_required"
  | "failed";

export function classifyAccountRpcError(
  error: { code?: string; message?: string } | null | undefined,
): AccountRpcErrorKind {
  if (!error) return "failed";
  const message = error.message ?? "";
  if (/transfer platform ownership/i.test(message)) return "sole_platform_owner";
  if (/mfa verification required/i.test(message)) return "mfa_required";
  if (/recent authentication required/i.test(message)) return "recent_auth_required";
  if (/storage cleanup required/i.test(message)) return "storage_cleanup_required";
  if (
    error.code === "PGRST202"
    || error.code === "42883"
    || /could not find the function|function .* does not exist|schema cache/i.test(message)
  ) {
    return "missing_migration";
  }
  return "failed";
}

/** Normalise the delete_own_account summary (idempotent retry shape). */
export function parseDeleteSummary(data: unknown): {
  deleted: boolean;
  alreadyDeleted: boolean;
} {
  const row = (Array.isArray(data) ? data[0] : data) as
    | { deleted?: unknown; already_deleted?: unknown }
    | null
    | undefined;
  return {
    deleted: row?.deleted === true,
    alreadyDeleted: row?.already_deleted === true,
  };
}

/**
 * Targeted storage objects that a post-removal re-list still shows.
 * Removal responses alone cannot prove deletion (a short batch may
 * mean files were already gone), so the re-list is the evidence:
 * an empty result means every targeted file is gone and deletion may
 * proceed; anything returned is still present and must be retried.
 */
export function remainingStorageObjects(
  targeted: StorageObjectRef[],
  relisted: StorageObjectRef[],
): StorageObjectRef[] {
  const present = new Set(relisted.map((object) => `${object.bucket}\n${object.path}`));
  return normalizeStorageObjects(targeted).filter(
    (object) => present.has(`${object.bucket}\n${object.path}`),
  );
}

/* ------------------------------------------------------------------ */
/* Deletion orchestration (idempotent partial-failure semantics)       */
/* ------------------------------------------------------------------ */

export type DeletionListResult =
  | { ok: true; objects: StorageObjectRef[] }
  | { ok: false; kind: AccountRpcErrorKind | "failed" };

export type DeletionDeps = {
  /** Enumerate every targeted file, fail-closed. Called before and after removal. */
  listAll: () => Promise<DeletionListResult>;
  /** Remove one batch in one bucket. `removed` is what the API confirmed. */
  removeBatch: (bucket: string, paths: string[]) => Promise<{ removed: number; failed: boolean }>;
  /** The delete_own_account RPC (itself idempotent: already_deleted). */
  deleteAccount: () => Promise<
    | { ok: true; summary: unknown }
    | { ok: false; kind: AccountRpcErrorKind }
  >;
  batchSize?: number;
};

export type DeletionOutcome =
  | { kind: "deleted"; storageRemoved: number; summary: unknown; alreadyDeleted: boolean }
  | { kind: "list_failed"; listKind: AccountRpcErrorKind | "failed"; storageRemoved: 0 }
  | { kind: "storage_verify_failed"; storageRemoved: number }
  | { kind: "storage_remove_failed"; storageRemoved: number; storageRemaining: number }
  | { kind: "delete_failed"; deleteKind: AccountRpcErrorKind; storageRemoved: number };

/**
 * Storage-then-database deletion with retry-safe partial failure:
 *
 * 1. List fail-closed. If enumeration fails, nothing is removed.
 * 2. Attempt every removal batch even if one fails (progress is
 *    kept; a retry only re-targets what the re-list still shows).
 * 3. Verify by re-listing — removal responses alone do not prove a
 *    file is gone. If anything targeted remains, or verification
 *    itself fails, the account RPC is NOT called.
 * 4. Only then delete the account. If the RPC fails after files are
 *    gone, a retry lists zero files and calls the RPC again; if the
 *    RPC succeeded but the response was lost, the retry reaches the
 *    same RPC and gets its idempotent already_deleted summary.
 *
 * Every outcome except "deleted" is safe to retry as-is.
 */
export async function runAccountDeletion(deps: DeletionDeps): Promise<DeletionOutcome> {
  const listed = await deps.listAll();
  if (!listed.ok) return { kind: "list_failed", listKind: listed.kind, storageRemoved: 0 };

  const targeted = normalizeStorageObjects(listed.objects);
  const byBucket = new Map<string, string[]>();
  for (const object of targeted) {
    const paths = byBucket.get(object.bucket) ?? [];
    paths.push(object.path);
    byBucket.set(object.bucket, paths);
  }

  let storageRemoved = 0;
  for (const [bucket, paths] of byBucket) {
    for (const batch of chunk(paths, deps.batchSize ?? 100)) {
      const result = await deps.removeBatch(bucket, batch);
      if (!result.failed) storageRemoved += result.removed;
    }
  }

  const relisted = await deps.listAll();
  if (!relisted.ok) return { kind: "storage_verify_failed", storageRemoved };
  const remaining = remainingStorageObjects(targeted, relisted.objects);
  if (remaining.length > 0) {
    return { kind: "storage_remove_failed", storageRemoved, storageRemaining: remaining.length };
  }

  const deleted = await deps.deleteAccount();
  if (!deleted.ok) {
    return { kind: "delete_failed", deleteKind: deleted.kind, storageRemoved };
  }
  return {
    kind: "deleted",
    storageRemoved,
    summary: deleted.summary,
    alreadyDeleted: parseDeleteSummary(deleted.summary).alreadyDeleted,
  };
}
