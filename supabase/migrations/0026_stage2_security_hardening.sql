-- Stage 2 security hardening (engineering-hardening audit, P0/P1).
--
-- STATUS: unexecuted against a real Supabase project/production.
-- It WAS executed in authoring on a WASM Postgres (PGlite) replay of
-- 0001-0026 with stubbed auth/storage schemas: the P0 reproduced at
-- 0025 (relation "public.courses" does not exist), this file applied
-- cleanly twice (idempotent), and the smoke suite passed twice.
-- Stubs are not Supabase (no GoTrue/PostgREST/storage service), so
-- still run it on a disposable Supabase project first
-- (scripts/db-replay.sh), then in production
-- BEFORE merging/deploying the matching application code. The matching
-- code refuses account deletion until account_deletion_preflight()
-- exists, so merging first disables deletion (honestly, deleting
-- nothing) rather than removing files for an account that survives;
-- every other app path keeps working pre-migration, just without the
-- protections below. Re-running this file is safe: every statement is
-- idempotent (create or replace / if not exists / revoke+grant).
--
-- What this fixes:
--   P0  delete_own_account() (0020) still referenced tables dropped by
--       0023, so it failed at runtime after /api/account had already
--       removed storage files. Recreated below referencing only live
--       tables (study_groups, group_members, group_invites, messages,
--       message_reactions via cascade, platform_admins).
--   P1  SECURITY DEFINER RPCs bypass RLS, so the restrictive MFA
--       policies from 0019 never gated them: a password-only (aal1)
--       session of an MFA-enrolled account could call group/admin/
--       deletion/refund RPCs directly through PostgREST. Every
--       user-callable definer RPC now checks public.mfa_satisfied()
--       first (credit consume/peek already did, 0021). Trigger-only
--       definer functions (bootstrap_profile, quota/protect triggers)
--       deliberately do NOT check: they run with no user JWT (signup)
--       or inside an already-gated statement, and gating them would
--       break account creation. SECURITY INVOKER RPCs
--       (save_academic_records, push_workspace_section) stay gated by
--       the 0019 restrictive policies on the tables they touch.
--   P1  Implicit database grants. Supabase default privileges grant
--       anon/authenticated broad table access, so several dormant RLS
--       policies were potentially live direct-write bypasses (forging
--       group_invites rows with a known token hash, reassigning
--       study_groups.created_by, backdating created_at past quota
--       triggers, writing workspace_sections around the CAS RPC).
--       Section 9 revokes everything on live public tables from
--       public/anon/authenticated and grants back only what src/
--       actually uses (static verification listed there), and revokes
--       the default privileges so future tables/functions start closed.
--       BEFORE applying, Archilles should capture the live grants for
--       comparison (read-only, Supabase SQL editor):
--         select table_name, grantee,
--                string_agg(privilege_type, ', ' order by privilege_type)
--           from information_schema.role_table_grants
--          where table_schema = 'public'
--            and grantee in ('anon', 'authenticated', 'public')
--          group by table_name, grantee order by 1, 2;
--       If that shows a grant the app relies on that section 9 does not
--       restore, stop and reconcile before applying.
--   P2  protect_last_group_admin had an INSERT branch its trigger
--       never fired on (trigger was UPDATE/DELETE only). Trigger now
--       covers INSERT, and the branch only guards the FIRST admin
--       (who must be the creator); later admin inserts by privileged
--       RPCs are allowed.
--   P2  A removed member could rejoin with the same invite code.
--       remove_group_member now records a ban (group_bans) that
--       join_study_group checks before consuming an invite use;
--       leaving voluntarily does not ban. unban_group_member() is the
--       admin recourse (no UI yet; callable via PostgREST/SQL editor
--       session as the admin, or delete the group_bans row as
--       postgres in the dashboard).
--   P2  created_at/joined_at could be supplied by the client on
--       direct inserts, defeating the rolling-window quota triggers
--       (0021) and successor ordering in account deletion. Guard
--       triggers force server time on insert and refuse changes.
--   P2  The sole platform owner could delete their own account and
--       orphan platform administration. delete_own_account and the
--       new account_deletion_preflight() refuse that case; transfer
--       ownership first (insert another platform_admins 'owner' row).
--
-- Lockout analysis: the MFA checks only affect sessions that are aal1
-- WITH a verified factor -- exactly the sessions 0019 already blocks
-- from tables/storage. No-factor and aal2 sessions see no change.
-- Recovery for a lost authenticator is unchanged from 0019 (remove
-- the factor in the dashboard / auth.mfa_factors as postgres).
-- The grant reset is the risky part: if src/ uses a table operation
-- section 9 missed, that path starts failing with permission errors
-- (fail-closed, no data loss) and the fix is one explicit grant.
-- Rollback: there is no down migration; forward-fix grants/RPC bodies
-- with 0027. group_bans rows are new data (bans); dropping the table
-- would silently unban everyone, so do not drop it as a rollback.

-- ------------------------------------------------------------------
-- 1. Group bans (removed members cannot rejoin on the same invite)
-- ------------------------------------------------------------------
create table if not exists public.group_bans (
  group_id uuid not null references public.study_groups(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  banned_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (group_id, user_id)
);

alter table public.group_bans enable row level security;
revoke all on table public.group_bans from public, anon, authenticated;
-- No permissive policy and no grants: only the definer RPCs below
-- (remove/join/unban) touch it. Restrictive MFA policy for
-- consistency with 0019, harmless while there are no grants.
drop policy if exists "mfa aal2 required when enrolled" on public.group_bans;
create policy "mfa aal2 required when enrolled"
  on public.group_bans as restrictive for all to authenticated
  using ((select public.mfa_satisfied()))
  with check ((select public.mfa_satisfied()));

create index if not exists group_bans_user_idx
  on public.group_bans (user_id);

-- ------------------------------------------------------------------
-- 2. RLS helpers: an aal1 session must not even probe membership/role
--    through these definer functions. Returning false/null also
--    strengthens every policy that calls them (storage included);
--    the 0019 restrictive policies already block the tables, this
--    closes the direct-RPC probe.
-- ------------------------------------------------------------------
create or replace function public.is_group_member(target_group uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.mfa_satisfied()
     and exists (
       select 1 from public.group_members gm
       where gm.group_id = target_group
         and gm.user_id = (select auth.uid())
     )
$$;

create or replace function public.group_role_for(target_group uuid)
returns public.group_role
language sql
stable
security definer
set search_path = ''
as $$
  select case when public.mfa_satisfied() then (
    select gm.role from public.group_members gm
    where gm.group_id = target_group
      and gm.user_id = (select auth.uid())
  ) end
$$;

revoke all on function public.is_group_member(uuid) from public, anon;
revoke all on function public.group_role_for(uuid) from public, anon;
grant execute on function public.is_group_member(uuid) to authenticated;
grant execute on function public.group_role_for(uuid) to authenticated;

-- Invite codes: 16 hex chars from two gen_random_uuid() draws (64
-- random bits; the first 8 hex chars of a v4 UUID are fully random).
-- Hashing uses pg_catalog.sha256 over the UTF-8 code, byte-identical
-- to the old digest(code, 'sha256'), so outstanding invite hashes
-- stay valid and no pgcrypto schema assumption remains. This lets
-- every function below pin search_path = '' and qualify everything.

-- ------------------------------------------------------------------
-- 3. Group RPCs, recreated from their latest bodies (0014/0016/0004)
--    with an MFA check before any read of consequence or mutation.
-- ------------------------------------------------------------------
create or replace function public.create_study_group(
  p_name text, p_description text default '', p_course_code text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_group uuid;
  v_code text;
  v_hash text;
  v_name text := pg_catalog.btrim(coalesce(p_name, ''));
begin
  if v_user is null then raise exception 'Sign in is required'; end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  if pg_catalog.length(v_name) < 2 or pg_catalog.length(v_name) > 100 then
    raise exception 'Group name must be between 2 and 100 characters';
  end if;
  if pg_catalog.length(coalesce(p_description, '')) > 500 then
    raise exception 'Description is too long';
  end if;
  if pg_catalog.length(coalesce(p_course_code, '')) > 40 then
    raise exception 'Course code is too long';
  end if;

  insert into public.study_groups(name, description, course_code, created_by)
  values (v_name, pg_catalog.btrim(coalesce(p_description, '')),
          pg_catalog.btrim(coalesce(p_course_code, '')), v_user)
  returning id into v_group;
  insert into public.group_members(group_id, user_id, role)
  values (v_group, v_user, 'admin')
  on conflict (group_id, user_id) do update set role = 'admin';

  loop
    v_code := pg_catalog.upper(
      pg_catalog.substr(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 1, 8)
      || pg_catalog.substr(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 1, 8)
    );
    v_hash := pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(v_code, 'UTF8')), 'hex');
    exit when not exists (
      select 1 from public.group_invites where token_hash = v_hash);
  end loop;
  insert into public.group_invites(group_id, token_hash, created_by, expires_at, max_uses)
  values (v_group, v_hash, v_user, pg_catalog.now() + interval '30 days', 100);

  return pg_catalog.jsonb_build_object('group_id', v_group, 'invite_code', v_code);
end;
$$;

create or replace function public.create_group_invite(p_group_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_code text;
  v_hash text;
begin
  if v_user is null then raise exception 'Sign in is required'; end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  if public.group_role_for(p_group_id) is distinct from 'admin' then
    raise exception 'Only a group admin can create an invite';
  end if;
  loop
    v_code := pg_catalog.upper(
      pg_catalog.substr(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 1, 8)
      || pg_catalog.substr(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 1, 8)
    );
    v_hash := pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(v_code, 'UTF8')), 'hex');
    exit when not exists (
      select 1 from public.group_invites where token_hash = v_hash);
  end loop;
  insert into public.group_invites(group_id, token_hash, created_by, expires_at, max_uses)
  values (p_group_id, v_hash, v_user, pg_catalog.now() + interval '30 days', 100);
  return v_code;
end;
$$;

create or replace function public.join_study_group(p_invite_code text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_code text := pg_catalog.regexp_replace(
    pg_catalog.upper(coalesce(p_invite_code, '')), '[^A-F0-9]', '', 'g');
  v_hash text;
  v_invite public.group_invites%rowtype;
begin
  if v_user is null then raise exception 'Sign in is required'; end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  if pg_catalog.length(v_code) <> 16 then
    raise exception 'Enter the 16-character invite code';
  end if;
  v_hash := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(v_code, 'UTF8')), 'hex');
  select * into v_invite from public.group_invites
  where token_hash = v_hash
    and expires_at > pg_catalog.now()
    and uses < max_uses
  for update;
  if not found then
    raise exception 'That invite code is invalid or has expired';
  end if;
  if exists (
    select 1 from public.group_members
    where group_id = v_invite.group_id and user_id = v_user
  ) then
    return v_invite.group_id;
  end if;
  -- A removed member stays out even with a valid code, and the
  -- attempt does not consume an invite use. The message names only
  -- the caller's own status, which they already know.
  if exists (
    select 1 from public.group_bans
    where group_id = v_invite.group_id and user_id = v_user
  ) then
    raise exception 'You were removed from this group. Ask a group admin to unban you before rejoining.';
  end if;
  update public.group_invites set uses = uses + 1 where id = v_invite.id;
  insert into public.group_members(group_id, user_id, role)
  values (v_invite.group_id, v_user, 'student')
  on conflict (group_id, user_id) do nothing;
  return v_invite.group_id;
end;
$$;

create or replace function public.revoke_group_invites(p_group_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_revoked integer;
begin
  if (select auth.uid()) is null then raise exception 'Sign in is required'; end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  if public.group_role_for(p_group_id) is distinct from 'admin' then
    raise exception 'Only a group admin can revoke invites';
  end if;
  update public.group_invites
  set expires_at = pg_catalog.now(), uses = max_uses
  where group_id = p_group_id
    and expires_at > pg_catalog.now()
    and uses < max_uses;
  get diagnostics v_revoked = row_count;
  return v_revoked;
end;
$$;

create or replace function public.set_group_member_role(
  p_group_id uuid, p_user_id uuid, p_role public.group_role
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_creator uuid;
begin
  if (select auth.uid()) is null then raise exception 'Sign in is required'; end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_group_id::text));
  if public.group_role_for(p_group_id) is distinct from 'admin' then
    raise exception 'Only a group admin can change member roles';
  end if;
  select created_by into v_creator
  from public.study_groups where id = p_group_id;
  if p_user_id = v_creator and p_role <> 'admin' then
    raise exception 'The group creator stays an admin';
  end if;
  update public.group_members set role = p_role
  where group_id = p_group_id and user_id = p_user_id;
  if not found then
    raise exception 'That user is not a member of this group';
  end if;
end;
$$;

create or replace function public.leave_study_group(p_group_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_creator uuid;
  v_admins integer;
begin
  if (select auth.uid()) is null then raise exception 'Sign in is required'; end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_group_id::text));
  select created_by into v_creator
  from public.study_groups where id = p_group_id;
  if v_creator = (select auth.uid()) then
    raise exception 'The group creator cannot leave their own group';
  end if;
  select count(*) into v_admins from public.group_members
  where group_id = p_group_id and role = 'admin';
  if v_admins <= 1 and exists (
    select 1 from public.group_members
    where group_id = p_group_id
      and user_id = (select auth.uid())
      and role = 'admin'
  ) then
    raise exception 'Promote another admin before leaving';
  end if;
  -- Voluntary leave: no ban row, the member may rejoin with an invite.
  delete from public.group_members
  where group_id = p_group_id and user_id = (select auth.uid());
  if not found then raise exception 'You are not a member of this group'; end if;
end;
$$;

create or replace function public.remove_group_member(p_group_id uuid, p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_creator uuid;
begin
  if (select auth.uid()) is null then raise exception 'Sign in is required'; end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  if p_user_id = (select auth.uid()) then
    raise exception 'Use leave to remove yourself from a group';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_group_id::text));
  if public.group_role_for(p_group_id) is distinct from 'admin' then
    raise exception 'Only a group admin can remove members';
  end if;
  select created_by into v_creator
  from public.study_groups where id = p_group_id;
  if p_user_id = v_creator then
    raise exception 'The group creator cannot be removed';
  end if;
  delete from public.group_members
  where group_id = p_group_id and user_id = p_user_id;
  if not found then
    raise exception 'That user is not a member of this group';
  end if;
  -- Removal is a ban: the same invite code must not readmit them.
  insert into public.group_bans(group_id, user_id, banned_by)
  values (p_group_id, p_user_id, (select auth.uid()))
  on conflict (group_id, user_id) do update
    set banned_by = excluded.banned_by, created_at = pg_catalog.now();
end;
$$;

create or replace function public.unban_group_member(p_group_id uuid, p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_removed integer;
begin
  if (select auth.uid()) is null then raise exception 'Sign in is required'; end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_group_id::text));
  if public.group_role_for(p_group_id) is distinct from 'admin' then
    raise exception 'Only a group admin can unban members';
  end if;
  delete from public.group_bans
  where group_id = p_group_id and user_id = p_user_id;
  get diagnostics v_removed = row_count;
  return v_removed > 0;
end;
$$;

create or replace function public.ensure_own_group_admin_membership(p_group_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_creator uuid;
  v_role public.group_role;
begin
  if v_user is null then raise exception 'Sign in is required'; end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  select created_by into v_creator
  from public.study_groups where id = p_group_id;
  if v_creator is null then raise exception 'Group not found'; end if;
  if v_creator <> v_user then
    raise exception 'Only the group creator can reconnect as owner';
  end if;
  insert into public.group_members(group_id, user_id, role)
  values (p_group_id, v_user, 'admin'::public.group_role)
  on conflict (group_id, user_id) do nothing;
  select role into v_role from public.group_members
  where group_id = p_group_id and user_id = v_user;
  return v_role::text;
end;
$$;

-- ------------------------------------------------------------------
-- 4. Platform admin stats (0014 body) + MFA check.
-- ------------------------------------------------------------------
create or replace function public.admin_dashboard_stats()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := (select auth.uid());
  v_stats jsonb;
begin
  if v_user_id is null then
    raise exception 'Admin access required' using errcode = '42501';
  end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.platform_admins pa
    where pa.user_id = v_user_id and pa.role in ('owner', 'admin')
  ) then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  select pg_catalog.jsonb_build_object(
    'total_users', (select count(*)::integer from auth.users),
    'new_users_30d', (select count(*)::integer from auth.users where created_at >= pg_catalog.now() - interval '30 days'),
    'active_users_7d', (select count(*)::integer from auth.users where last_sign_in_at >= pg_catalog.now() - interval '7 days'),
    'active_users_30d', (select count(*)::integer from auth.users where last_sign_in_at >= pg_catalog.now() - interval '30 days'),
    'total_groups', (select count(*)::integer from public.study_groups),
    'new_groups_30d', (select count(*)::integer from public.study_groups where created_at >= pg_catalog.now() - interval '30 days'),
    'total_memberships', (select count(*)::integer from public.group_members),
    'total_messages', (select count(*)::integer from public.messages),
    'messages_7d', (select count(*)::integer from public.messages where created_at >= pg_catalog.now() - interval '7 days'),
    'feedback_7d', (select count(*)::integer from public.messages where message_type = 'feedback' and created_at >= pg_catalog.now() - interval '7 days'),
    'group_files', (select count(*)::integer from storage.objects where bucket_id = 'colosseum-resources'),
    'group_file_bytes', (select coalesce(sum(coalesce(nullif(metadata->>'size', '')::bigint, 0)), 0)::bigint from storage.objects where bucket_id = 'colosseum-resources'),
    'textbook_pdfs', (select count(*)::integer from storage.objects where bucket_id = 'colosseum-textbooks'),
    'textbook_bytes', (select coalesce(sum(coalesce(nullif(metadata->>'size', '')::bigint, 0)), 0)::bigint from storage.objects where bucket_id = 'colosseum-textbooks'),
    'academic_courses', (select count(*)::integer from public.academic_courses),
    'verified_academic_courses', (select count(*)::integer from public.academic_courses c join public.academic_terms t on t.id = c.term_id where t.status = 'verified'),
    'draft_academic_courses', (select count(*)::integer from public.academic_courses c join public.academic_terms t on t.id = c.term_id where t.status = 'draft'),
    'signups_by_day', (
      select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('day', pg_catalog.to_char(days.day, 'YYYY-MM-DD'), 'count', daily.total) order by days.day), '[]'::jsonb)
      from pg_catalog.generate_series(CURRENT_DATE - 13, CURRENT_DATE, interval '1 day') as days(day)
      cross join lateral (
        select count(*)::integer as total from auth.users u
        where u.created_at >= days.day::date and u.created_at < days.day::date + interval '1 day'
      ) daily
    ),
    'group_activity', (
      select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'name', recent.name,
        'members', recent.member_count,
        'messages_7d', recent.messages_7d,
        'last_message_at', recent.last_message_at
      ) order by recent.last_message_at desc nulls last, recent.created_at desc), '[]'::jsonb)
      from (
        select g.id, g.name, g.created_at,
          (select count(*)::integer from public.group_members gm where gm.group_id = g.id) as member_count,
          (select count(*)::integer from public.messages m where m.group_id = g.id and m.created_at >= pg_catalog.now() - interval '7 days') as messages_7d,
          (select max(m.created_at) from public.messages m where m.group_id = g.id) as last_message_at
        from public.study_groups g
        order by last_message_at desc nulls last, g.created_at desc
        limit 8
      ) recent
    )
  ) into v_stats;

  return v_stats;
end;
$$;

-- ------------------------------------------------------------------
-- 5. Credit refund (0021 body) + MFA check. Consume/peek already
--    check (0021); refund was the one credit RPC that did not, so an
--    aal1 session could refund a reservation it somehow held.
-- ------------------------------------------------------------------
create or replace function public.refund_ai_request_units(
  p_feature text, p_units integer, p_reservation_id uuid
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_user uuid := (select auth.uid());
  reservation public.ai_credit_reservations%rowtype;
  window_count integer;
  refundable integer;
begin
  if target_user is null then
    raise exception 'Authentication required';
  end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  if p_units is null or p_units < 1 or p_reservation_id is null then
    return 0;
  end if;

  select * into reservation
  from public.ai_credit_reservations
  where id = p_reservation_id
    and user_id = target_user
    and feature = p_feature
    and created_at > pg_catalog.now() - interval '2 hours'
  for update;
  if not found then
    return 0;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      target_user::text || ':' || p_feature || ':' || reservation.window_started_at::text, 0)
  );

  select request_count into window_count
  from public.ai_request_windows
  where user_id = target_user
    and feature = p_feature
    and window_started_at = reservation.window_started_at;

  refundable := least(
    p_units,
    reservation.units - reservation.refunded_units,
    coalesce(window_count, 0)
  );
  if refundable <= 0 then
    return 0;
  end if;

  update public.ai_request_windows
  set request_count = greatest(request_count - refundable, 0)
  where user_id = target_user
    and feature = p_feature
    and window_started_at = reservation.window_started_at;

  update public.ai_credit_reservations
  set refunded_units = refunded_units + refundable
  where id = reservation.id;

  return refundable;
end;
$$;

-- ------------------------------------------------------------------
-- 6. Account export/deletion: storage listing + preflight + delete.
--    Ordering contract with /api/account: preflight (proves this
--    migration is applied, MFA is satisfied, and the caller is not
--    the sole platform owner) -> list files -> remove files through
--    the Storage API -> re-list to verify -> delete_own_account().
--    Every step is safe to retry: removing already-removed files is
--    a no-op re-list, and a second delete call reports
--    already_deleted. Nothing is removed before preflight passes,
--    so the old files-gone-account-intact failure cannot recur.
-- ------------------------------------------------------------------
create or replace function public.list_own_storage_objects()
returns table (
  bucket_id text,
  name text,
  size_bytes bigint,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if (select auth.uid()) is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  return query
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
  where (
      (o.bucket_id = 'colosseum-textbooks'
        and (storage.foldername(o.name))[1] = (select auth.uid())::text)
      or
      (o.bucket_id = 'colosseum-resources'
        and (storage.foldername(o.name))[2] = (select auth.uid())::text)
    )
  order by o.bucket_id, o.name;
end;
$$;

create or replace function public.account_deletion_preflight()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_sole_owner boolean := false;
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  select exists (
    select 1 from public.platform_admins pa
    where pa.user_id = v_user and pa.role = 'owner'
  ) and (
    select count(*) from public.platform_admins pa where pa.role = 'owner'
  ) <= 1 into v_sole_owner;
  return pg_catalog.jsonb_build_object(
    'migration', '0026',
    'ready', not v_sole_owner,
    'sole_platform_owner', v_sole_owner
  );
end;
$$;

-- P0 fix: same group-transfer rules as 0020, but only live tables.
-- Non-cascading references to profiles that remain after 0023:
-- study_groups.created_by, group_invites.created_by,
-- messages.sender_id (group_bans.banned_by is ON DELETE SET NULL,
-- group_bans.user_id cascades). Everything else cascades from
-- auth.users/profiles: group_members, message_reactions,
-- academic_terms/courses, workspace_sections, platform_admins,
-- ai_request_windows, ai_credit_reservations.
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
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;

  -- Serialize concurrent deletion attempts for the same account and
  -- take the same per-group advisory locks the leave/role RPCs use,
  -- in group-id order, so a transfer cannot race a member leaving
  -- or being demoted.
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

  -- Already gone (deleted from another device while this token was
  -- still valid): the desired end state holds, report it instead of
  -- failing. This is what makes a retry after a lost response safe.
  perform 1 from auth.users u where u.id = v_user for update;
  if not found then
    return pg_catalog.jsonb_build_object(
      'deleted', false,
      'already_deleted', true
    );
  end if;

  -- Never orphan platform administration: the sole owner must hand
  -- ownership to another account first. Checked inside the RPC so a
  -- direct PostgREST call cannot bypass the API preflight.
  if exists (
    select 1 from public.platform_admins pa
    where pa.user_id = v_user and pa.role = 'owner'
  ) and (
    select count(*) from public.platform_admins pa where pa.role = 'owner'
  ) <= 1 then
    raise exception 'Transfer platform ownership to another account before deleting yours'
      using errcode = 'P0001';
  end if;

  select exists (
    select 1 from public.platform_admins pa where pa.user_id = v_user
  ) into v_was_platform_admin;

  -- Owned groups: transfer to the oldest other admin, else the
  -- oldest other member; delete the group when nobody else is in it.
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

  -- The user's own authored/shared content in surviving groups.
  -- Messages have no anonymised-sender option (sender_id NOT NULL),
  -- so deletion removes them; reactions to them cascade. Invites the
  -- user created are revoked by deletion. Bans the user issued keep
  -- protecting their groups (banned_by nulls via ON DELETE SET NULL);
  -- bans against the user cascade with the profile.
  delete from public.messages m where m.sender_id = v_user;
  delete from public.group_invites gi where gi.created_by = v_user;

  -- Guard: nothing may still reference the profile through a
  -- non-cascading foreign key. If a future migration adds such a
  -- table, this raises and rolls everything back instead of failing
  -- halfway through the auth delete with a raw FK error. Keep this
  -- list in sync when adding tables that reference profiles.
  if exists (select 1 from public.study_groups sg where sg.created_by = v_user)
     or exists (select 1 from public.group_invites gi where gi.created_by = v_user)
     or exists (select 1 from public.messages m where m.sender_id = v_user)
  then
    raise exception 'Account deletion blocked by remaining references';
  end if;

  -- Finally the auth user; cascades remove the profile, synced
  -- workspace, platform-admin row, AI windows/reservations,
  -- memberships, bans against the user, academic records, reactions,
  -- and the auth schema's identities/sessions/factors.
  -- protect_last_group_admin lets the membership cascade through
  -- (pg_trigger_depth check); successors were promoted above.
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

comment on function public.delete_own_account() is
  'Deletes the caller''s own account (auth.uid() only, MFA-gated): transfers created groups to the oldest other admin/member or deletes solo groups, promotes a successor where the caller was sole admin, deletes the caller''s messages and invites, refuses for the sole platform owner, then deletes the auth user so profile/workspace/academic rows cascade. Storage files must be removed via the Storage API before calling, after account_deletion_preflight() (see /api/account).';

comment on function public.account_deletion_preflight() is
  'Proves migration 0026 is applied, the session satisfies MFA, and the caller is not the sole platform owner, before /api/account removes any storage files.';

comment on function public.list_own_storage_objects() is
  'Lists the caller''s own objects in colosseum-textbooks (<uid>/...) and colosseum-resources (<group>/<uid>/...), including files in groups the caller has left. MFA-gated. Used by account export and deletion.';

-- ------------------------------------------------------------------
-- 7. Last-admin trigger: cover INSERT, guard only the first admin.
-- ------------------------------------------------------------------
create or replace function public.protect_last_group_admin()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_creator uuid;
begin
  -- A group delete (or account deletion) cascades into group_members
  -- through an internal FK trigger; that cascade must be allowed to
  -- remove the final admin row.
  if tg_op = 'DELETE' and pg_catalog.pg_trigger_depth() > 1 then
    return old;
  end if;

  if tg_op = 'INSERT' then
    -- The first administrator of a group must be its creator. Later
    -- admin inserts (privileged RPCs) are fine. Direct client inserts
    -- are already closed by the grant reset; this is the backstop if
    -- a grant or policy ever reopens them.
    if new.role = 'admin' and not exists (
      select 1 from public.group_members gm
      where gm.group_id = new.group_id and gm.role = 'admin'
    ) then
      select sg.created_by into v_creator
      from public.study_groups sg where sg.id = new.group_id;
      if v_creator is distinct from new.user_id then
        raise exception 'Only the group creator can become its first administrator';
      end if;
    end if;
    return new;
  end if;

  if old.role = 'admin'
     and (tg_op = 'DELETE' or new.role <> 'admin'
          or new.group_id <> old.group_id or new.user_id <> old.user_id)
     and not exists (
       select 1 from public.group_members gm
       where gm.group_id = old.group_id
         and gm.role = 'admin'
         and gm.user_id <> old.user_id
     ) then
    raise exception 'A group must retain at least one administrator';
  end if;

  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

drop trigger if exists protect_last_group_admin_trigger on public.group_members;
create trigger protect_last_group_admin_trigger
  before insert or update or delete on public.group_members
  for each row execute function public.protect_last_group_admin();

-- ------------------------------------------------------------------
-- 8. Server-time guards: quota windows and successor ordering must
--    not be backdatable by whoever inserts the row.
-- ------------------------------------------------------------------
create or replace function public.protect_created_at()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := pg_catalog.now();
    return new;
  end if;
  if new.created_at is distinct from old.created_at then
    raise exception 'created_at cannot be changed';
  end if;
  return new;
end;
$$;

create or replace function public.protect_joined_at()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.joined_at := pg_catalog.now();
    return new;
  end if;
  if new.joined_at is distinct from old.joined_at then
    raise exception 'joined_at cannot be changed';
  end if;
  return new;
end;
$$;

drop trigger if exists protect_created_at_trigger on public.study_groups;
create trigger protect_created_at_trigger
  before insert or update of created_at on public.study_groups
  for each row execute function public.protect_created_at();

drop trigger if exists protect_created_at_trigger on public.messages;
create trigger protect_created_at_trigger
  before insert or update of created_at on public.messages
  for each row execute function public.protect_created_at();

drop trigger if exists protect_created_at_trigger on public.group_invites;
create trigger protect_created_at_trigger
  before insert or update of created_at on public.group_invites
  for each row execute function public.protect_created_at();

drop trigger if exists protect_joined_at_trigger on public.group_members;
create trigger protect_joined_at_trigger
  before insert or update of joined_at on public.group_members
  for each row execute function public.protect_joined_at();

-- ------------------------------------------------------------------
-- 9. Explicit grant reset for live public tables.
--    Static verification (src/, 2026-12-30): direct table use is
--      profiles            select(id, display_name) [+ FK embeds]
--      study_groups        select            (create via RPC)
--      group_members       select            (join/role/leave via RPC)
--      messages            select, insert
--      message_reactions   select, insert, delete
--      academic_terms      select; insert/update via the SECURITY
--                          INVOKER save_academic_records RPC
--      academic_courses    select, delete; insert/update via RPC
--      platform_admins     select
--      workspace_sections  select; insert/update via the SECURITY
--                          INVOKER push_workspace_section RPC
--    Everything else (group_invites, academic_institutions,
--    ai_request_windows, ai_credit_reservations, group_bans) is
--    RPC-only or unused and gets no grant. Dormant permissive
--    policies on those paths stay in place but unreachable without
--    grants; RLS restrictive MFA policies still apply on top of the
--    grants restored here. profiles update is column-scoped to the
--    two self-editable fields so a future settings edit cannot touch
--    id/institution_id/created_at.
-- ------------------------------------------------------------------
revoke all on table
  public.profiles, public.study_groups, public.group_members,
  public.group_invites, public.messages, public.message_reactions,
  public.academic_institutions, public.academic_terms,
  public.academic_courses, public.platform_admins,
  public.workspace_sections, public.ai_request_windows,
  public.ai_credit_reservations, public.group_bans
from public, anon, authenticated;

grant select (id, display_name) on table public.profiles to authenticated;
grant update (display_name, avatar_path) on table public.profiles to authenticated;
grant select on table public.study_groups to authenticated;
grant select on table public.group_members to authenticated;
grant select, insert on table public.messages to authenticated;
grant select, insert, delete on table public.message_reactions to authenticated;
grant select, insert, update on table public.academic_terms to authenticated;
grant select, insert, update, delete on table public.academic_courses to authenticated;
grant select on table public.platform_admins to authenticated;
grant select, insert, update on table public.workspace_sections to authenticated;

-- Function grants: user-callable RPCs to authenticated only;
-- trigger/internal functions to nobody (they run as their owner).
revoke all on function
  public.mfa_satisfied(),
  public.create_study_group(text, text, text),
  public.create_group_invite(uuid),
  public.join_study_group(text),
  public.revoke_group_invites(uuid),
  public.set_group_member_role(uuid, uuid, public.group_role),
  public.leave_study_group(uuid),
  public.remove_group_member(uuid, uuid),
  public.unban_group_member(uuid, uuid),
  public.ensure_own_group_admin_membership(uuid),
  public.admin_dashboard_stats(),
  public.consume_ai_request(text),
  public.consume_ai_request_units(text, integer),
  public.refund_ai_request_units(text, integer, uuid),
  public.peek_ai_request(text),
  public.save_academic_records(jsonb),
  public.push_workspace_section(text, jsonb, bigint, text),
  public.push_workspace_section(text, jsonb, bigint, text, integer),
  public.list_own_storage_objects(),
  public.account_deletion_preflight(),
  public.delete_own_account()
from public, anon;
grant execute on function
  public.mfa_satisfied(),
  public.create_study_group(text, text, text),
  public.create_group_invite(uuid),
  public.join_study_group(text),
  public.revoke_group_invites(uuid),
  public.set_group_member_role(uuid, uuid, public.group_role),
  public.leave_study_group(uuid),
  public.remove_group_member(uuid, uuid),
  public.unban_group_member(uuid, uuid),
  public.ensure_own_group_admin_membership(uuid),
  public.admin_dashboard_stats(),
  public.consume_ai_request(text),
  public.consume_ai_request_units(text, integer),
  public.refund_ai_request_units(text, integer, uuid),
  public.peek_ai_request(text),
  public.save_academic_records(jsonb),
  public.push_workspace_section(text, jsonb, bigint, text),
  public.push_workspace_section(text, jsonb, bigint, text, integer),
  public.list_own_storage_objects(),
  public.account_deletion_preflight(),
  public.delete_own_account()
to authenticated;

revoke all on function
  public.protect_last_group_admin(),
  public.bootstrap_profile(),
  public.ensure_group_creator_is_admin(),
  public.enforce_group_creation_quota(),
  public.enforce_message_rate_limit(),
  public.enforce_storage_quota(),
  public.protect_workspace_section_version(),
  public.protect_created_at(),
  public.protect_joined_at()
from public, anon, authenticated;

-- Future objects start closed: whoever adds a table/function must
-- grant explicitly (and add the 0019 restrictive MFA policy).
-- Applies to objects created by the role running this migration
-- (postgres via the SQL editor / Supabase CLI).
alter default privileges in schema public
  revoke all on tables from public, anon, authenticated;
alter default privileges in schema public
  revoke all on sequences from public, anon, authenticated;
alter default privileges in schema public
  revoke execute on functions from public, anon, authenticated;

-- Make PostgREST pick up new functions/grants immediately.
notify pgrst, 'reload schema';
