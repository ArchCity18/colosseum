import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { reportServerError } from "@/lib/observability";
import {
  GROUP_RESOURCE_BUCKET,
  TEXTBOOK_BUCKET,
  buildAccountExport,
  classifyAccountRpcError,
  hasRecentAuth,
  isDeleteConfirmed,
  isOwnStoragePath,
  runAccountDeletion,
  type AccountRpcErrorKind,
  type StorageObjectRef,
} from "@/lib/account-data";
import {
  API_BODY_CAPS, API_ROUTE_BUDGETS_MS, bodyTooLargeBody, createRouteDeadline,
  deadlineFailureBody, readJsonBody, type RouteDeadline,
} from "@/lib/api-reliability";

export const maxDuration = 120;

/**
 * Self-serve account data export (GET) and account deletion (DELETE).
 *
 * Both act only on the signed-in caller: every query is filtered to
 * auth.uid() and row-level security backs that up. Deletion ordering
 * (migration 0026): account_deletion_preflight proves the migration
 * is applied, MFA is satisfied and the caller is not the sole
 * platform owner BEFORE anything is removed; then files are listed,
 * removed through the Storage API, and re-listed to verify; only
 * then does delete_own_account transfer/delete created groups,
 * remove the caller's group content, and delete the auth user so
 * profile/workspace/academic rows cascade. Every step is safe to
 * retry after a partial failure. See migration 0026 for the rules.
 */

const STORAGE_REMOVE_CHUNK = 100;
const STORAGE_LIST_PAGE = 1000;
const STORAGE_LIST_MAX_DEPTH = 6;

type Supabase = NonNullable<Awaited<ReturnType<typeof createClient>>>;

async function getUser(request: NextRequest) {
  const supabase = await createClient(request);
  if (!supabase) {
    return { error: NextResponse.json({ error: "Account access is not configured." }, { status: 503 }) };
  }
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) {
    return { error: NextResponse.json({ error: "Sign in to access your account data." }, { status: 401 }) };
  }
  if (requestBearerNeedsMfa(request, user)) {
    return { error: NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 }) };
  }
  return { supabase, user };
}

type OwnStorageResult =
  | { ok: true; objects: StorageObjectRef[] }
  | { ok: false; kind: AccountRpcErrorKind };

/**
 * The caller's files in both buckets, via the security-definer listing
 * RPC. This also finds group files left behind in groups the user has
 * left, which the Storage list API cannot see (its read policy
 * requires current membership).
 */
async function listOwnStorageObjects(supabase: Supabase, userId: string): Promise<OwnStorageResult> {
  const { data, error } = await supabase.rpc("list_own_storage_objects");
  if (error) {
    void reportServerError("account.failed", null, { route: "/api/account", code: error.code });
    return { ok: false, kind: classifyAccountRpcError(error) };
  }
  const rows = (data ?? []) as Array<{
    bucket_id: string; name: string; size_bytes: number | string | null;
    created_at: string | null; updated_at: string | null;
  }>;
  const objects: StorageObjectRef[] = [];
  for (const row of rows) {
    // Defence in depth: never export or delete a path that is not in
    // the caller's own folder, whatever enumeration returned.
    if (!isOwnStoragePath(row.bucket_id, row.name, userId)) {
      console.error("Storage listing returned a path outside the caller's folder; refusing");
      return { ok: false, kind: "failed" };
    }
    objects.push({
      bucket: row.bucket_id,
      path: row.name,
      sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }
  return { ok: true, objects };
}

/**
 * Recursive Storage-API listing of one prefix. The strict result
 * reports listing errors instead of swallowing them: deletion must
 * refuse rather than proceed past files it could not enumerate
 * (the old sole-group listing swallowed errors and orphaned files).
 */
async function listStoragePrefixStrict(
  supabase: Supabase,
  bucket: string,
  prefix: string,
  depth = 0,
): Promise<{ objects: StorageObjectRef[]; failed: boolean }> {
  if (depth > STORAGE_LIST_MAX_DEPTH) return { objects: [], failed: true };
  const objects: StorageObjectRef[] = [];
  for (let offset = 0; ; offset += STORAGE_LIST_PAGE) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, {
      limit: STORAGE_LIST_PAGE,
      offset,
      sortBy: { column: "name", order: "asc" },
    });
    if (error || !data) {
      if (error) console.error("Storage prefix listing failed", { bucket });
      return { objects, failed: true };
    }
    for (const entry of data) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.id === null) {
        const nested = await listStoragePrefixStrict(supabase, bucket, path, depth + 1);
        objects.push(...nested.objects);
        if (nested.failed) return { objects, failed: true };
      } else {
        const size = (entry.metadata as { size?: unknown } | null)?.size;
        objects.push({
          bucket,
          path,
          sizeBytes: typeof size === "number" ? size : null,
          createdAt: entry.created_at ?? null,
          updatedAt: entry.updated_at ?? null,
        });
      }
    }
    if (data.length < STORAGE_LIST_PAGE) break;
  }
  return { objects, failed: false };
}

/** Tolerant listing for the export fallback only (warns, never deletes). */
async function listStoragePrefix(
  supabase: Supabase,
  bucket: string,
  prefix: string,
): Promise<StorageObjectRef[]> {
  return (await listStoragePrefixStrict(supabase, bucket, prefix)).objects;
}

async function loadGroupMemberships(supabase: Supabase, userId: string) {
  const { data, error } = await supabase
    .from("group_members")
    .select("group_id,role,joined_at,study_groups(id,name,created_by)")
    .eq("user_id", userId)
    .order("joined_at", { ascending: true });
  if (error) return { error };
  const memberships = (data ?? []).map((row) => {
    const group = row.study_groups as unknown as
      { id: string; name: string; created_by: string } | null;
    return {
      groupId: row.group_id as string,
      groupName: group?.name ?? null,
      role: row.role as string,
      joinedAt: (row.joined_at as string | null) ?? null,
      isCreator: group?.created_by === userId,
    };
  });
  return { memberships };
}

export async function GET(request: NextRequest) {
  if (request.headers.get("origin") && !isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request could not be verified." }, { status: 403 });
  }
  const auth = await getUser(request);
  if ("error" in auth) return auth.error;
  const { supabase, user } = auth;

  const [profile, sections, terms, memberships] = await Promise.all([
    // Only id/display_name are granted on profiles (migration 0010);
    // email and sign-in basics come from the auth user record.
    supabase.from("profiles").select("id,display_name").eq("id", user.id).maybeSingle(),
    supabase.from("workspace_sections")
      .select("section,data,revision,updated_at")
      .eq("user_id", user.id)
      .order("section", { ascending: true }),
    supabase.from("academic_terms")
      .select("id,label,status,created_at,academic_courses(id,client_id,code,name,credits,grade,grade_points,is_included,course_status,created_at)")
      .eq("user_id", user.id)
      .order("created_at", { ascending: true }),
    loadGroupMemberships(supabase, user.id),
  ]);

  const failed = [profile, sections, terms].find((result) => result.error)
    ?? ("error" in memberships ? memberships : null);
  if (failed?.error) {
    void reportServerError("account.failed", null, { route: "/api/account", code: failed.error.code });
    return NextResponse.json(
      { error: "Could not build your export. Please try again." },
      { status: 500 },
    );
  }

  const warnings: string[] = [];
  let documents: StorageObjectRef[];
  const listed = await listOwnStorageObjects(supabase, user.id);
  if (listed.ok) {
    documents = listed.objects;
  } else if (listed.kind === "missing_migration") {
    // Listing RPC not applied yet: fall back to listing the folders
    // the Storage API can see, and say plainly what may be missing.
    documents = [
      ...await listStoragePrefix(supabase, TEXTBOOK_BUCKET, user.id),
    ];
    for (const membership of memberships.memberships ?? []) {
      documents.push(...await listStoragePrefix(
        supabase, GROUP_RESOURCE_BUCKET, `${membership.groupId}/${user.id}`,
      ));
    }
    documents = documents.filter((document) =>
      isOwnStoragePath(document.bucket, document.path, user.id));
    warnings.push(
      "File list built without the account-deletion update (migrations 0020/0026): files you uploaded to groups you have since left may be missing from this list.",
    );
  } else if (listed.kind === "mfa_required") {
    return NextResponse.json(
      { error: "Complete your two-step verification first.", code: "mfa_required" },
      { status: 403 },
    );
  } else {
    return NextResponse.json(
      { error: "Could not list your stored files for the export. Please try again." },
      { status: 502 },
    );
  }

  const providers = (user.app_metadata?.providers as unknown[] | undefined)
    ?.filter((provider): provider is string => typeof provider === "string") ?? [];
  const exportedAt = new Date().toISOString();
  const body = buildAccountExport({
    exportedAt,
    account: {
      id: user.id,
      email: user.email ?? null,
      displayName: profile.data?.display_name
        ?? (user.user_metadata?.display_name as string | undefined)
        ?? null,
      createdAt: user.created_at ?? null,
      lastSignInAt: user.last_sign_in_at ?? null,
      signInProviders: providers,
    },
    workspaceSections: (sections.data ?? []).map((row) => ({
      section: row.section as string,
      data: row.data,
      revision: Number(row.revision),
      updatedAt: (row.updated_at as string | null) ?? null,
    })),
    academicRecords: {
      terms: terms.data ?? [],
      goals: [], // academic_goals was dead schema, dropped in migration 0023
    },
    documents,
    groupMemberships: memberships.memberships ?? [],
    warnings,
  });

  const filename = `colosseum-account-export-${exportedAt.slice(0, 10)}.json`;
  return NextResponse.json(body, {
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}

/**
 * Files in sole-member groups the caller created. Those groups are
 * deleted by the RPC, so the whole group folder goes too — including
 * files former members left behind, which would otherwise be orphaned
 * with no group and no owner able to remove them. The caller is the
 * group admin, which the storage delete policy allows (migration
 * 0001). Only when the caller is verifiably the only member.
 * Fail-closed: any listing error is reported, never swallowed into
 * an empty list that would let deletion orphan those files.
 */
async function listSoleOwnedGroupFiles(
  supabase: Supabase,
  userId: string,
): Promise<{ ok: true; objects: StorageObjectRef[] } | { ok: false }> {
  const { data: owned, error: ownedError } = await supabase
    .from("study_groups").select("id").eq("created_by", userId);
  if (ownedError) return { ok: false };
  if (!owned?.length) return { ok: true, objects: [] };
  const ownedIds = owned.map((row) => row.id as string);
  const { data: members, error: membersError } = await supabase
    .from("group_members").select("group_id,user_id").in("group_id", ownedIds);
  if (membersError || !members) return { ok: false };

  const objects: StorageObjectRef[] = [];
  for (const groupId of ownedIds) {
    const groupMembers = members.filter((row) => row.group_id === groupId);
    const soleMember = groupMembers.length === 1 && groupMembers[0].user_id === userId;
    if (!soleMember) continue;
    const files = await listStoragePrefixStrict(supabase, GROUP_RESOURCE_BUCKET, groupId);
    if (files.failed) return { ok: false };
    objects.push(...files.objects.filter((file) => file.path.startsWith(`${groupId}/`)));
  }
  return { ok: true, objects };
}

async function handleDelete(request: NextRequest, deadline: RouteDeadline) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request could not be verified." }, { status: 403 });
  }
  const auth = await getUser(request);
  if ("error" in auth) return auth.error;
  const { supabase, user } = auth;

  const read = await readJsonBody(request, API_BODY_CAPS.accountDelete, deadline.signal);
  if (!read.ok) {
    if (read.kind === "too_large") {
      return NextResponse.json(
        bodyTooLargeBody("That deletion request is too large.", read.maxBytes),
        { status: 413 });
    }
    return NextResponse.json({ error: "Could not read the deletion request." }, { status: 400 });
  }
  const body: unknown = read.value;
  const confirmation = (body as { confirmation?: unknown } | null)?.confirmation;
  if (!isDeleteConfirmed(confirmation, user.email)) {
    return NextResponse.json(
      { error: "Type your account email exactly to confirm deletion.", code: "confirmation_mismatch" },
      { status: 400 },
    );
  }

  // Recent-auth gate: a silently refreshed session is not enough for
  // an irreversible action. amr timestamps (sign-in / MFA verify) are
  // the proof; last_sign_in_at is the fallback.
  const { data: claimsData } = await supabase.auth.getClaims();
  const recent = hasRecentAuth(
    { amr: claimsData?.claims?.amr, lastSignInAt: user.last_sign_in_at },
    Date.now(),
  );
  if (!recent) {
    return NextResponse.json(
      {
        error: "For safety, deletion needs a fresh sign-in. Sign out, sign back in, then return to Settings to delete your account.",
        code: "recent_auth_required",
      },
      { status: 403 },
    );
  }

  // Preflight BEFORE removing anything (migration 0026): proves the
  // fixed deletion RPC exists, this session satisfies MFA, and the
  // caller is not the sole platform owner. Pre-0026 the deletion RPC
  // is broken by dropped tables, so refusing here -- deleting
  // nothing -- is the honest degradation, never files-first.
  const { data: preflight, error: preflightError } =
    await supabase.rpc("account_deletion_preflight");
  if (preflightError) {
    const kind = classifyAccountRpcError(preflightError);
    void reportServerError("account.failed", null, { route: "/api/account", code: preflightError.code });
    return NextResponse.json(
      {
        error: kind === "missing_migration"
          ? "Account deletion is not switched on yet (database update 0032 has not been applied). Nothing was deleted."
          : kind === "mfa_required"
            ? "Complete your two-step verification first. Nothing was deleted."
            : "Could not verify account deletion is ready, so nothing was deleted. Please try again.",
        code: kind === "missing_migration" ? "migration_required"
          : kind === "mfa_required" ? "mfa_required"
          : kind === "recent_auth_required" ? "recent_auth_required" : "preflight_failed",
      },
      { status: kind === "missing_migration" ? 503 : kind === "mfa_required" || kind === "recent_auth_required" ? 403 : 502 },
    );
  }
  const preflightRow = (Array.isArray(preflight) ? preflight[0] : preflight) as
    | { ready?: unknown; sole_platform_owner?: unknown }
    | null;
  if (preflightRow?.ready !== true) {
    return NextResponse.json(
      {
        error: preflightRow?.sole_platform_owner === true
          ? "You are the only platform owner. Transfer platform ownership to another account before deleting yours. Nothing was deleted."
          : "Account deletion is not ready yet. Nothing was deleted.",
        code: preflightRow?.sole_platform_owner === true
          ? "sole_platform_owner" : "preflight_failed",
      },
      { status: 403 },
    );
  }

  // Enumerate -> remove -> verify by re-listing -> delete account,
  // orchestrated by runAccountDeletion (account-data.ts): every
  // partial-failure outcome is retry-safe and the account RPC is
  // only called once targeted files are verifiably gone. A retry
  // after storage removal lists zero files and goes straight to
  // the RPC; a retry after a lost success response gets the RPC's
  // idempotent already_deleted summary.
  const outcome = await runAccountDeletion({
    batchSize: STORAGE_REMOVE_CHUNK,
    listAll: async () => {
      const listed = await listOwnStorageObjects(supabase, user.id);
      if (!listed.ok) return { ok: false, kind: listed.kind };
      const soleGroupFiles = await listSoleOwnedGroupFiles(supabase, user.id);
      if (!soleGroupFiles.ok) return { ok: false, kind: "failed" as const };
      return { ok: true, objects: [...listed.objects, ...soleGroupFiles.objects] };
    },
    removeBatch: async (bucket, paths) => {
      if (deadline.signal.aborted) return { removed: 0, failed: true };
      const { data: removed, error } = await supabase.storage.from(bucket).remove(paths);
      if (error || !removed) {
        console.error("Storage removal failed during account deletion", { bucket });
        return { removed: 0, failed: true };
      }
      return { removed: removed.length, failed: false };
    },
    deleteAccount: async () => {
      const { data: summary, error: rpcError } = await supabase.rpc("delete_own_account_confirmed", { p_confirmation: confirmation });
      if (rpcError) {
        void reportServerError("account.failed", null, { route: "/api/account", code: rpcError.code });
        return { ok: false, kind: classifyAccountRpcError(rpcError) };
      }
      return { ok: true, summary };
    },
  });

  if (outcome.kind === "list_failed") {
    return NextResponse.json(
      {
        error: outcome.listKind === "mfa_required"
          ? "Complete your two-step verification first. Nothing was deleted."
          : "Could not list your stored files, so nothing was deleted. Please try again.",
        code: outcome.listKind === "mfa_required" ? "mfa_required" : "storage_list_failed",
        retryable: true,
      },
      { status: outcome.listKind === "mfa_required" ? 403 : 502 },
    );
  }
  if (outcome.kind === "storage_verify_failed") {
    return NextResponse.json(
      {
        error: "Some stored files may have been removed, but removal could not be verified, so your account was not deleted. Please try again — retrying is safe.",
        code: "storage_verify_failed",
        storageRemoved: outcome.storageRemoved,
        retryable: true,
      },
      { status: 502 },
    );
  }
  if (outcome.kind === "storage_remove_failed") {
    if (deadline.signal.aborted) {
      const failure = deadlineFailureBody(
        deadline,
        "Some stored files were removed and your account was not deleted. Retrying only targets what remains.",
      );
      return NextResponse.json(
        { ...failure.body, storageRemoved: outcome.storageRemoved, storageRemaining: outcome.storageRemaining, retryable: true },
        { status: failure.status },
      );
    }
    return NextResponse.json(
      {
        error: "Some of your stored files could not be removed, so your account was not deleted. Please try again — retrying only targets what remains.",
        code: "storage_remove_failed",
        storageRemoved: outcome.storageRemoved,
        storageRemaining: outcome.storageRemaining,
        retryable: true,
      },
      { status: 502 },
    );
  }
  if (outcome.kind === "delete_failed") {
    const kind = outcome.deleteKind;
    return NextResponse.json(
      {
        error: kind === "mfa_required"
          ? "Your stored files were removed, but two-step verification is required to finish deleting your account. Complete it, then try again — retrying is safe."
          : kind === "sole_platform_owner"
            ? "Your stored files were removed, but you are the only platform owner. Transfer platform ownership, then try again — retrying is safe."
            : kind === "recent_auth_required"
              ? "Your stored files were removed, but deletion needs a fresh sign-in to finish. Sign in again, then retry — retrying is safe."
              : kind === "storage_cleanup_required"
                ? "Some stored files remain, so your account was not deleted. Please try again — retrying only targets what remains."
                : kind === "missing_migration"
                  ? "Your stored files were removed, but the account-deletion database update (0032) is missing. Apply it, then try again — retrying is safe."
              : "Your stored files were removed, but your account could not be deleted. Please try again — retrying is safe.",
        code: kind === "mfa_required" ? "mfa_required"
          : kind === "sole_platform_owner" ? "sole_platform_owner"
            : kind === "recent_auth_required" ? "recent_auth_required"
              : kind === "storage_cleanup_required" ? "storage_cleanup_required"
                : kind === "missing_migration" ? "migration_required" : "delete_failed",
        storageRemoved: outcome.storageRemoved,
        retryable: true,
      },
      { status: kind === "mfa_required" || kind === "sole_platform_owner" || kind === "recent_auth_required" ? 403
        : kind === "missing_migration" ? 503 : 500 },
    );
  }

  return NextResponse.json(
    {
      deleted: true,
      alreadyDeleted: outcome.alreadyDeleted,
      storageRemoved: outcome.storageRemoved,
      summary: outcome.summary,
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export async function DELETE(request: NextRequest) {
  const deadline = createRouteDeadline(request.signal, API_ROUTE_BUDGETS_MS.accountDelete);
  try {
    return await handleDelete(request, deadline);
  } finally {
    deadline.dispose();
  }
}
