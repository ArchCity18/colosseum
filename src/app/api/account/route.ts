import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { reportServerError } from "@/lib/observability";
import {
  GROUP_RESOURCE_BUCKET,
  TEXTBOOK_BUCKET,
  buildAccountExport,
  chunk,
  hasRecentAuth,
  isDeleteConfirmed,
  isOwnStoragePath,
  type StorageObjectRef,
} from "@/lib/account-data";

/**
 * Self-serve account data export (GET) and account deletion (DELETE).
 *
 * Both act only on the signed-in caller: every query is filtered to
 * auth.uid() and row-level security backs that up. Deletion removes
 * the caller's storage files through the Storage API first, then calls
 * the delete_own_account RPC (migration 0020), which transfers or
 * deletes created groups, removes the caller's group content, and
 * deletes the auth user so profile/workspace/academic rows cascade.
 * See that migration for the full group/FK rules.
 */

const MAX_BODY_BYTES = 4 * 1024;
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

function isMissingFunction(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  // PGRST202: function not in schema cache. 42883: undefined function.
  return error.code === "PGRST202" || error.code === "42883"
    || /list_own_storage_objects|delete_own_account/.test(error.message ?? "");
}

type OwnStorageResult =
  | { ok: true; objects: StorageObjectRef[] }
  | { ok: false; missingMigration: boolean };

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
    return { ok: false, missingMigration: isMissingFunction(error) };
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
      return { ok: false, missingMigration: false };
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

/** Recursive Storage-API listing of one prefix (export fallback only). */
async function listStoragePrefix(
  supabase: Supabase,
  bucket: string,
  prefix: string,
  depth = 0,
): Promise<StorageObjectRef[]> {
  if (depth > STORAGE_LIST_MAX_DEPTH) return [];
  const objects: StorageObjectRef[] = [];
  for (let offset = 0; ; offset += STORAGE_LIST_PAGE) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, {
      limit: STORAGE_LIST_PAGE,
      offset,
      sortBy: { column: "name", order: "asc" },
    });
    if (error || !data) {
      if (error) console.error("Storage prefix listing failed", { bucket });
      break;
    }
    for (const entry of data) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.id === null) {
        objects.push(...await listStoragePrefix(supabase, bucket, path, depth + 1));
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
  return objects;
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
  } else if (listed.missingMigration) {
    // Migration 0020 not applied yet: fall back to listing the folders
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
      "File list built without the account-deletion update (migration 0020): files you uploaded to groups you have since left may be missing from this list.",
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
 */
async function listSoleOwnedGroupFiles(
  supabase: Supabase,
  userId: string,
): Promise<StorageObjectRef[]> {
  const { data: owned, error: ownedError } = await supabase
    .from("study_groups").select("id").eq("created_by", userId);
  if (ownedError || !owned?.length) return [];
  const ownedIds = owned.map((row) => row.id as string);
  const { data: members, error: membersError } = await supabase
    .from("group_members").select("group_id,user_id").in("group_id", ownedIds);
  if (membersError || !members) return [];

  const objects: StorageObjectRef[] = [];
  for (const groupId of ownedIds) {
    const groupMembers = members.filter((row) => row.group_id === groupId);
    const soleMember = groupMembers.length === 1 && groupMembers[0].user_id === userId;
    if (!soleMember) continue;
    const files = await listStoragePrefix(supabase, GROUP_RESOURCE_BUCKET, groupId);
    objects.push(...files.filter((file) => file.path.startsWith(`${groupId}/`)));
  }
  return objects;
}

export async function DELETE(request: NextRequest) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request could not be verified." }, { status: 403 });
  }
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "That deletion request is too large." }, { status: 413 });
  }
  const auth = await getUser(request);
  if ("error" in auth) return auth.error;
  const { supabase, user } = auth;

  let body: unknown;
  try { body = await request.json(); }
  catch { return NextResponse.json({ error: "Could not read the deletion request." }, { status: 400 }); }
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

  // Enumerate files BEFORE removing anything. If the listing RPC is
  // missing, migration 0020 has not been applied and the deletion RPC
  // will not exist either — refuse now rather than deleting files for
  // an account that then survives.
  const listed = await listOwnStorageObjects(supabase, user.id);
  if (!listed.ok) {
    return NextResponse.json(
      {
        error: listed.missingMigration
          ? "Account deletion is not switched on yet (database update 0020 has not been applied). Nothing was deleted."
          : "Could not list your stored files, so nothing was deleted. Please try again.",
        code: listed.missingMigration ? "migration_required" : "storage_list_failed",
      },
      { status: listed.missingMigration ? 503 : 502 },
    );
  }

  const soleGroupFiles = await listSoleOwnedGroupFiles(supabase, user.id);
  const byBucket = new Map<string, Set<string>>();
  for (const object of [...listed.objects, ...soleGroupFiles]) {
    if (!byBucket.has(object.bucket)) byBucket.set(object.bucket, new Set());
    byBucket.get(object.bucket)?.add(object.path);
  }

  let storageRemoved = 0;
  for (const [bucket, paths] of byBucket) {
    for (const batch of chunk([...paths], STORAGE_REMOVE_CHUNK)) {
      const { data: removed, error } = await supabase.storage.from(bucket).remove(batch);
      if (error || !removed || removed.length < batch.length) {
        console.error("Storage removal incomplete during account deletion", { bucket });
        return NextResponse.json(
          {
            error: "Some of your stored files could not be removed, so your account was not deleted. Please try again.",
            code: "storage_remove_failed",
            storageRemoved,
          },
          { status: 502 },
        );
      }
      storageRemoved += removed.length;
    }
  }

  const { data: summary, error: rpcError } = await supabase.rpc("delete_own_account");
  if (rpcError) {
    void reportServerError("account.failed", null, { route: "/api/account", code: rpcError.code });
    return NextResponse.json(
      {
        error: "Your stored files were removed, but your account could not be deleted. Please try again — retrying is safe.",
        code: "delete_failed",
        storageRemoved,
      },
      { status: 500 },
    );
  }

  return NextResponse.json(
    { deleted: true, storageRemoved, summary },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
