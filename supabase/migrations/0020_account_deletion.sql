-- Self-serve account deletion and data export (Phase 1 hardening).
--
-- Apply this in the Supabase SQL editor BEFORE deploying the matching
-- application code (Settings -> "Your data" export/delete, backed by
-- /api/account). The export endpoint still works without it via a
-- storage-listing fallback, but deletion refuses to start until this
-- migration is applied, so files are never removed for an account that
-- then cannot be deleted.
--
-- Test on a disposable Supabase project first, with at least: a solo
-- account, a group creator with other members, a sole admin who is not
-- the creator, and an account with group messages/attachments. This
-- migration creates two functions and changes no existing rows.
--
-- Why an RPC at all: deleting auth.users cascades to profiles (0001),
-- workspace_sections (0018), platform_admins (0005) and
-- ai_request_windows (0012), and from profiles to group_members,
-- academic_* , study_tasks/sessions, documents, flashcard_reviews,
-- quiz_attempts, message_reactions and ai_usage_records. But several
-- foreign keys to profiles have NO cascade and would block the delete
-- outright:
--   study_groups.created_by, group_invites.created_by,
--   courses.created_by, resources.uploader_id, messages.sender_id,
--   flashcard_decks.owner_id, quizzes.owner_id
-- delete_own_account() resolves every one of those first, in one
-- transaction, then deletes the auth user and lets the cascades finish.
--
-- Storage files are NOT deleted here. Supabase storage objects must be
-- removed through the Storage API, not by deleting storage.objects
-- rows. /api/account removes the caller's files first (enumerated by
-- list_own_storage_objects below, which also finds files left behind
-- in groups the user has since left), then calls delete_own_account().
-- If file removal fails, the account is untouched and deletion can be
-- retried; if this RPC fails after files were removed, the account
-- remains and deletion can simply be retried.
--
-- Group rules (documented in Privacy/Help/Terms):
-- - A group the user created passes to its oldest other admin, else
--   its oldest other member (joined_at, then user_id for a stable
--   tie-break). The successor is promoted to admin and becomes
--   created_by, so the group keeps an owner and an administrator.
-- - A created group with no other members is deleted with the account
--   (its messages/resources/courses/decks/quizzes/documents cascade).
-- - In a group the user did not create but is the sole admin of, the
--   oldest other member is promoted so the group is not left
--   admin-less.
-- - The user's own messages, uploaded resources, invites they created,
--   and decks/quizzes/documents they own are deleted, including in
--   groups that survive under a successor. Courses they created in a
--   surviving group stay, re-attributed to the group's (new) creator,
--   because deleting them would strip other members' organisation.
-- - Memberships, reactions, reviews, attempts, academic records, the
--   synced workspace and the profile cascade away with the auth user.

-- 1. Enumerate the caller's own storage objects across both private
-- buckets, including group files in groups they have left (the storage
-- list API cannot see those: its read policy requires membership).
-- SECURITY DEFINER is required to read storage.objects beyond RLS;
-- safety comes from filtering strictly to auth.uid() folder segments —
-- textbooks are <uid>/..., group resources are <group>/<uid>/...
-- (migrations 0001/0002). There is no user parameter to abuse.
create or replace function public.list_own_storage_objects()
returns table (
  bucket_id text,
  name text,
  size_bytes bigint,
  created_at timestamptz,
  updated_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    o.bucket_id,
    o.name,
    case
      when o.metadata ->> 'size' ~ '^[0-9]+$'
        then (o.metadata ->> 'size')::bigint
    end as size_bytes,
    o.created_at,
    o.updated_at
  from storage.objects o
  where (select auth.uid()) is not null
    and (
      (o.bucket_id = 'colosseum-textbooks'
        and (storage.foldername(o.name))[1] = (select auth.uid())::text)
      or
      (o.bucket_id = 'colosseum-resources'
        and (storage.foldername(o.name))[2] = (select auth.uid())::text)
    )
  order by o.bucket_id, o.name;
$$;

revoke all on function public.list_own_storage_objects() from public, anon;
grant execute on function public.list_own_storage_objects() to authenticated;

-- 2. Delete the caller's own account. auth.uid() only: there is no
-- parameter, so this can never be aimed at another user. Returns a
-- jsonb summary of group transfers/deletions for the API response.
-- Idempotent-ish: a second call with a still-valid token after the
-- user row is gone reports already_deleted instead of erroring, and
-- every step is safe to re-run after a partial failure outside this
-- transaction (inside it, everything commits or nothing does).
create or replace function public.delete_own_account()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_group record;
  v_successor uuid;
  v_transferred jsonb := '[]'::jsonb;
  v_deleted_groups jsonb := '[]'::jsonb;
  v_promoted jsonb := '[]'::jsonb;
  v_was_platform_admin boolean := false;
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  -- Serialize concurrent deletion attempts for the same account
  -- (double-click, two devices) and take the same per-group advisory
  -- locks the leave/role RPCs use (0016), in group-id order, so a
  -- transfer cannot race a member leaving or being demoted.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('delete_own_account:' || v_user::text, 0)
  );
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(gid::text))
  from (
    select gm.group_id as gid
    from public.group_members gm
    where gm.user_id = v_user
    union
    select sg.id
    from public.study_groups sg
    where sg.created_by = v_user
  ) groups_to_lock
  order by gid;

  -- Lock the auth row. If it is already gone (deleted from another
  -- device while this token was still valid), say so instead of
  -- failing: the desired end state already holds.
  perform 1 from auth.users u where u.id = v_user for update;
  if not found then
    return pg_catalog.jsonb_build_object(
      'deleted', false,
      'already_deleted', true
    );
  end if;

  select exists (
    select 1 from public.platform_admins pa where pa.user_id = v_user
  ) into v_was_platform_admin;

  -- Owned groups: transfer to the oldest other admin, else the oldest
  -- other member; delete the group when nobody else is in it.
  for v_group in
    select sg.id
    from public.study_groups sg
    where sg.created_by = v_user
    order by sg.id
    for update
  loop
    select gm.user_id into v_successor
    from public.group_members gm
    where gm.group_id = v_group.id
      and gm.user_id <> v_user
    order by (gm.role = 'admin') desc, gm.joined_at asc, gm.user_id asc
    limit 1;

    if v_successor is null then
      delete from public.study_groups sg where sg.id = v_group.id;
      v_deleted_groups := v_deleted_groups || pg_catalog.jsonb_build_array(v_group.id);
    else
      -- Promote before re-attributing: the group must never sit
      -- without an admin, and protect_last_group_admin (0002/0008)
      -- would otherwise block removing the departing admin later.
      update public.group_members gm
      set role = 'admin'
      where gm.group_id = v_group.id and gm.user_id = v_successor;
      update public.study_groups sg
      set created_by = v_successor
      where sg.id = v_group.id;
      v_transferred := v_transferred || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'group_id', v_group.id,
          'new_owner_id', v_successor
        )
      );
    end if;
    v_successor := null;
  end loop;

  -- Groups the user did not create but is the sole admin of: promote
  -- the oldest other member so the group keeps an administrator.
  -- (Owned groups were handled above; their created_by no longer
  -- equals v_user, and their successor is already an admin.)
  for v_group in
    select gm.group_id as id
    from public.group_members gm
    join public.study_groups sg on sg.id = gm.group_id
    where gm.user_id = v_user
      and gm.role = 'admin'
      and sg.created_by <> v_user
      and not exists (
        select 1 from public.group_members other_admin
        where other_admin.group_id = gm.group_id
          and other_admin.role = 'admin'
          and other_admin.user_id <> v_user
      )
    order by gm.group_id
  loop
    select gm.user_id into v_successor
    from public.group_members gm
    where gm.group_id = v_group.id
      and gm.user_id <> v_user
    order by gm.joined_at asc, gm.user_id asc
    limit 1;
    if v_successor is not null then
      update public.group_members gm
      set role = 'admin'
      where gm.group_id = v_group.id and gm.user_id = v_successor;
      v_promoted := v_promoted || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'group_id', v_group.id,
          'new_admin_id', v_successor
        )
      );
    end if;
    v_successor := null;
  end loop;

  -- Courses the user created in surviving groups stay for the other
  -- members, re-attributed to the group's (new) creator. Courses in
  -- deleted groups already cascaded away with the group.
  update public.courses c
  set created_by = sg.created_by
  from public.study_groups sg
  where sg.id = c.group_id
    and c.created_by = v_user;

  -- The user's own authored/shared content. Messages have no
  -- anonymised-sender option (sender_id is NOT NULL), so account
  -- deletion removes them; reactions to them cascade. Decks/quizzes
  -- cascade to cards/questions and to other members' reviews/attempts
  -- on them. Invites the user created are revoked by deletion.
  delete from public.messages m where m.sender_id = v_user;
  delete from public.resources r where r.uploader_id = v_user;
  delete from public.group_invites gi where gi.created_by = v_user;
  delete from public.flashcard_decks d where d.owner_id = v_user;
  delete from public.quizzes q where q.owner_id = v_user;
  delete from public.documents doc where doc.owner_id = v_user;

  -- Guard: nothing may still reference the profile through a
  -- non-cascading foreign key. If a future migration adds such a
  -- table, this raises and rolls everything back instead of failing
  -- halfway through the auth delete with a raw FK error. (It can only
  -- check the tables known today; keep it in sync when adding tables
  -- that reference profiles.)
  if exists (select 1 from public.study_groups sg where sg.created_by = v_user)
     or exists (select 1 from public.group_invites gi where gi.created_by = v_user)
     or exists (select 1 from public.courses c where c.created_by = v_user)
     or exists (select 1 from public.resources r where r.uploader_id = v_user)
     or exists (select 1 from public.messages m where m.sender_id = v_user)
     or exists (select 1 from public.flashcard_decks d where d.owner_id = v_user)
     or exists (select 1 from public.quizzes q where q.owner_id = v_user)
  then
    raise exception 'Account deletion blocked by remaining references';
  end if;

  -- Finally the auth user. Cascades remove the profile, synced
  -- workspace, platform-admin row, AI request windows, memberships,
  -- academic records, tasks/sessions, reviews, attempts, reactions,
  -- usage records, and the auth schema's own identities/sessions/
  -- factors. protect_last_group_admin lets the membership cascade
  -- through (pg_trigger_depth check, migration 0008); successors were
  -- promoted above so no surviving group loses its last admin.
  delete from auth.users u where u.id = v_user;

  return pg_catalog.jsonb_build_object(
    'deleted', true,
    'already_deleted', false,
    'transferred_groups', v_transferred,
    'deleted_groups', v_deleted_groups,
    'promoted_admin_groups', v_promoted,
    'was_platform_admin', v_was_platform_admin
  );
end;
$$;

revoke all on function public.delete_own_account() from public, anon;
grant execute on function public.delete_own_account() to authenticated;

comment on function public.delete_own_account() is
  'Deletes the caller''s own account (auth.uid() only): transfers created groups to the oldest other admin/member or deletes solo groups, promotes a successor where the caller was sole admin, deletes the caller''s messages/resources/invites/decks/quizzes/documents, then deletes the auth user so profile/workspace/academic rows cascade. Storage files must be removed via the Storage API before calling (see /api/account).';

comment on function public.list_own_storage_objects() is
  'Lists the caller''s own objects in colosseum-textbooks (<uid>/...) and colosseum-resources (<group>/<uid>/...), including files in groups the caller has left. Used by account export and deletion.';
