-- Stage 2 security smoke tests: call the RPCs for real.
--
-- Run AFTER a full migration replay (scripts/db-replay.sh does
-- `supabase db reset` then this file). Everything runs in one
-- transaction and rolls back, so no test data survives and the file
-- is re-runnable. Any failed expectation raises and, with
-- ON_ERROR_STOP=1, fails the run.
--
-- This is the test class that catches the Stage 1 P0: PL/pgSQL
-- bodies are not validated at CREATE time, so only calling
-- delete_own_account() after 0023 dropped its tables proves 0026
-- fixed it. Regex/static pins cannot do that.
--
-- STATUS: passed in authoring on a WASM Postgres (PGlite) replay
-- with stubbed auth/storage schemas (twice, rollback-clean). First
-- run against a real Supabase stack is CI / Archilles' machine.

begin;

-- Fixed test users. Inserting into auth.users fires bootstrap_profile.
insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values
  ('11111111-1111-1111-1111-111111111111', 'authenticated', 'authenticated',
   'a@smoke.test', '', now(), '{}', '{"display_name":"A"}', now(), now()),
  ('22222222-2222-2222-2222-222222222222', 'authenticated', 'authenticated',
   'b@smoke.test', '', now(), '{}', '{"display_name":"B"}', now(), now()),
  ('33333333-3333-3333-3333-333333333333', 'authenticated', 'authenticated',
   'c@smoke.test', '', now(), '{}', '{"display_name":"C"}', now(), now()),
  ('44444444-4444-4444-4444-444444444444', 'authenticated', 'authenticated',
   'd@smoke.test', '', now(), '{}', '{"display_name":"D"}', now(), now()),
  ('55555555-5555-5555-5555-555555555555', 'authenticated', 'authenticated',
   'e@smoke.test', '', now(), '{}', '{"display_name":"E"}', now(), now());

-- Helper: act as a user at a given assurance level. SECURITY INVOKER
-- so it works while the session role is authenticated; pg_temp is
-- per-session and this file is one session.
create function pg_temp.act_as(p_user uuid, p_aal text) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    jsonb_build_object('sub', p_user, 'role', 'authenticated', 'aal', p_aal)::text,
    true);
end;
$$;
grant execute on function pg_temp.act_as(uuid, text) to authenticated;

-- Keep ids/codes between DO blocks.
create temp table smoke_state (key text primary key, value text) on commit drop;
grant all on table smoke_state to authenticated;

-- ------------------------------------------------------------------
-- Happy paths + ban/rejoin (A admin, B member; nobody has MFA yet,
-- so aal1 must behave exactly as before 0026).
-- ------------------------------------------------------------------
set local role authenticated;
select pg_temp.act_as('11111111-1111-1111-1111-111111111111', 'aal1');
do $$
declare v jsonb;
begin
  v := public.create_study_group('Smoke group', '', 'SMK101');
  insert into smoke_state values ('group', v ->> 'group_id');
  insert into smoke_state values ('invite', v ->> 'invite_code');
  if length(v ->> 'invite_code') <> 16 then
    raise exception 'smoke: invite code must be 16 chars, got %', v;
  end if;
end;
$$;

select pg_temp.act_as('22222222-2222-2222-2222-222222222222', 'aal1');
do $$
declare v_group uuid;
begin
  v_group := public.join_study_group(
    (select value from smoke_state where key = 'invite'));
  if v_group::text <> (select value from smoke_state where key = 'group') then
    raise exception 'smoke: join returned wrong group %', v_group;
  end if;
  -- Re-join while already a member is a no-op success.
  perform public.join_study_group(
    (select value from smoke_state where key = 'invite'));
end;
$$;

select pg_temp.act_as('11111111-1111-1111-1111-111111111111', 'aal1');
do $$
declare
  v_group uuid := (select value::uuid from smoke_state where key = 'group');
  v_b uuid := '22222222-2222-2222-2222-222222222222';
begin
  perform public.set_group_member_role(v_group, v_b, 'moderator');
  if public.group_role_for(v_group) <> 'admin' then
    raise exception 'smoke: A must still be admin';
  end if;
  perform public.remove_group_member(v_group, v_b);
end;
$$;

-- Removed member cannot rejoin on the same invite...
select pg_temp.act_as('22222222-2222-2222-2222-222222222222', 'aal1');
do $$
begin
  begin
    perform public.join_study_group(
      (select value from smoke_state where key = 'invite'));
    raise exception 'smoke: banned member rejoined';
  exception when others then
    if sqlerrm not like '%removed from this group%' then raise; end if;
  end;
end;
$$;

-- ...until an admin unbans; voluntary leave does not ban.
select pg_temp.act_as('11111111-1111-1111-1111-111111111111', 'aal1');
do $$
declare v_group uuid := (select value::uuid from smoke_state where key = 'group');
begin
  if not public.unban_group_member(
       v_group, '22222222-2222-2222-2222-222222222222') then
    raise exception 'smoke: unban should report a removed ban';
  end if;
end;
$$;
select pg_temp.act_as('22222222-2222-2222-2222-222222222222', 'aal1');
do $$
declare v_group uuid := (select value::uuid from smoke_state where key = 'group');
begin
  perform public.join_study_group(
    (select value from smoke_state where key = 'invite'));
  perform public.leave_study_group(v_group);
  perform public.join_study_group(
    (select value from smoke_state where key = 'invite'));
end;
$$;

-- ------------------------------------------------------------------
-- Grant reset: dormant direct-write paths are closed, app paths open.
-- ------------------------------------------------------------------
reset role;
do $$
begin
  if has_table_privilege('anon', 'public.study_groups', 'select')
     or has_table_privilege('anon', 'public.messages', 'select')
     or has_table_privilege('anon', 'public.profiles', 'select') then
    raise exception 'smoke: anon must have no table grants';
  end if;
  if has_table_privilege('authenticated', 'public.group_invites', 'select')
     or has_table_privilege('authenticated', 'public.group_invites', 'insert')
     or has_table_privilege('authenticated', 'public.study_groups', 'insert')
     or has_table_privilege('authenticated', 'public.study_groups', 'update')
     or has_table_privilege('authenticated', 'public.group_members', 'insert')
     or has_table_privilege('authenticated', 'public.group_members', 'delete')
     or has_table_privilege('authenticated', 'public.messages', 'update')
     or has_table_privilege('authenticated', 'public.messages', 'delete')
     or has_table_privilege('authenticated', 'public.workspace_sections', 'delete')
     or has_table_privilege('authenticated', 'public.ai_request_windows', 'select')
     or has_table_privilege('authenticated', 'public.group_bans', 'select') then
    raise exception 'smoke: dormant direct-write grant still open';
  end if;
  if not has_table_privilege('authenticated', 'public.study_groups', 'select')
     or not has_table_privilege('authenticated', 'public.group_members', 'select')
     or not has_table_privilege('authenticated', 'public.messages', 'insert')
     or not has_table_privilege('authenticated', 'public.message_reactions', 'delete')
     or not has_table_privilege('authenticated', 'public.academic_courses', 'delete')
     or not has_table_privilege('authenticated', 'public.workspace_sections', 'select')
     or not has_column_privilege('authenticated', 'public.profiles', 'display_name', 'select') then
    raise exception 'smoke: an app table path lost its grant';
  end if;
  -- Stage 4 (0027): workspace writes are RPC-only; direct update
  -- must stay revoked so the revision CAS cannot be bypassed.
  if has_table_privilege('authenticated', 'public.workspace_sections', 'insert')
     or has_table_privilege('authenticated', 'public.workspace_sections', 'update')
     or has_table_privilege('authenticated', 'public.workspace_sections', 'delete') then
    raise exception 'smoke: workspace_sections direct write grant returned (0027 regression)';
  end if;
  if has_column_privilege('authenticated', 'public.profiles', 'institution_id', 'select')
     or has_column_privilege('authenticated', 'public.profiles', 'created_at', 'update') then
    raise exception 'smoke: profiles grant wider than id/display_name + self-edit columns';
  end if;
end;
$$;

-- Direct forged invite insert is refused for an authenticated admin.
set local role authenticated;
select pg_temp.act_as('11111111-1111-1111-1111-111111111111', 'aal1');
do $$
begin
  begin
    insert into public.group_invites(group_id, token_hash, created_by, expires_at, max_uses)
    values ((select value::uuid from smoke_state where key = 'group'),
            'forged', '11111111-1111-1111-1111-111111111111',
            now() + interval '365 days', 100000);
    raise exception 'smoke: direct invite forgery succeeded';
  exception when insufficient_privilege then null;
  end;
end;
$$;

-- created_at cannot be backdated past the message rate-limit window.
do $$
declare
  v_group uuid := (select value::uuid from smoke_state where key = 'group');
  v_created timestamptz;
begin
  insert into public.messages(group_id, sender_id, body, created_at)
  values (v_group, '11111111-1111-1111-1111-111111111111', 'smoke',
          now() - interval '365 days')
  returning created_at into v_created;
  if v_created < now() - interval '1 minute' then
    raise exception 'smoke: message created_at was backdated to %', v_created;
  end if;
end;
$$;

-- ------------------------------------------------------------------
-- Last-admin trigger INSERT gap: first admin must be the creator.
-- Build a zero-admin group with triggers bypassed (superuser only),
-- then prove the INSERT branch fires.
-- ------------------------------------------------------------------
reset role;
set local session_replication_role = replica;
insert into public.study_groups(id, name, created_by)
values ('99999999-9999-9999-9999-999999999999', 'Zero admin smoke',
        '11111111-1111-1111-1111-111111111111');
set local session_replication_role = origin;
do $$
begin
  begin
    insert into public.group_members(group_id, user_id, role)
    values ('99999999-9999-9999-9999-999999999999',
            '55555555-5555-5555-5555-555555555555', 'admin');
    raise exception 'smoke: non-creator became first admin via INSERT';
  exception when others then
    if sqlerrm not like '%first administrator%' then raise; end if;
  end;
  insert into public.group_members(group_id, user_id, role)
  values ('99999999-9999-9999-9999-999999999999',
          '11111111-1111-1111-1111-111111111111', 'admin');
  begin
    delete from public.group_members
    where group_id = '99999999-9999-9999-9999-999999999999'
      and user_id = '11111111-1111-1111-1111-111111111111';
    raise exception 'smoke: last admin deleted directly';
  exception when others then
    if sqlerrm not like '%at least one administrator%' then raise; end if;
  end;
end;
$$;

-- ------------------------------------------------------------------
-- MFA: D has a verified factor. aal1 is denied everywhere; aal2 works.
-- ------------------------------------------------------------------
insert into auth.mfa_factors (
  id, user_id, friendly_name, factor_type, status, secret,
  created_at, updated_at
) values (
  'dddddddd-dddd-dddd-dddd-dddddddddddd',
  '44444444-4444-4444-4444-444444444444',
  'smoke', 'totp'::auth.factor_type, 'verified'::auth.factor_status,
  'smoke-secret', now(), now()
);
insert into storage.objects(bucket_id, name, metadata)
values ('colosseum-textbooks',
        '44444444-4444-4444-4444-444444444444/smoke.pdf',
        '{"size": 123}'::jsonb);

set local role authenticated;
select pg_temp.act_as('44444444-4444-4444-4444-444444444444', 'aal1');
do $$
declare v_group uuid := (select value::uuid from smoke_state where key = 'group');
begin
  if public.mfa_satisfied() then
    raise exception 'smoke: aal1 with verified factor must not satisfy MFA';
  end if;
  if public.is_group_member(v_group) then
    raise exception 'smoke: aal1 membership probe must be false';
  end if;
  begin perform public.create_study_group('Nope', '', '');
    raise exception 'smoke: aal1 create_study_group allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
  begin perform public.join_study_group(
      (select value from smoke_state where key = 'invite'));
    raise exception 'smoke: aal1 join_study_group allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
  begin perform public.list_own_storage_objects();
    raise exception 'smoke: aal1 list_own_storage_objects allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
  begin perform public.account_deletion_preflight();
    raise exception 'smoke: aal1 preflight allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
  begin perform public.delete_own_account();
    raise exception 'smoke: aal1 delete_own_account allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
  begin perform public.admin_dashboard_stats();
    raise exception 'smoke: aal1 admin_dashboard_stats allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
  begin perform public.refund_ai_request_units('assistant', 1,
      '00000000-0000-0000-0000-000000000001');
    raise exception 'smoke: aal1 refund allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
  -- Single-credit wrapper: grant revoked in 0031 for everyone.
  begin perform public.consume_ai_request('assistant');
    raise exception 'smoke: consume_ai_request still callable';
  exception when insufficient_privilege then null; end;
  begin perform public.consume_ai_request_units('assistant', 1);
    raise exception 'smoke: aal1 consume allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
end;
$$;

select pg_temp.act_as('44444444-4444-4444-4444-444444444444', 'aal2');
do $$
declare v_count integer;
begin
  if not public.mfa_satisfied() then
    raise exception 'smoke: aal2 must satisfy MFA';
  end if;
  select count(*) into v_count from public.list_own_storage_objects();
  if v_count <> 1 then
    raise exception 'smoke: D should list exactly their 1 file, got %', v_count;
  end if;
  if (public.account_deletion_preflight() ->> 'ready')::boolean is not true then
    raise exception 'smoke: D preflight should be ready';
  end if;
  perform public.join_study_group(
    (select value from smoke_state where key = 'invite'));
end;
$$;

-- Admin-side RPCs at aal1: enrol A, prove denial, then aal2 works.
reset role;
insert into auth.mfa_factors (
  id, user_id, friendly_name, factor_type, status, secret,
  created_at, updated_at
) values (
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  '11111111-1111-1111-1111-111111111111',
  'smoke', 'totp'::auth.factor_type, 'verified'::auth.factor_status,
  'smoke-secret', now(), now()
);
set local role authenticated;
select pg_temp.act_as('11111111-1111-1111-1111-111111111111', 'aal1');
do $$
declare
  v_group uuid := (select value::uuid from smoke_state where key = 'group');
  v_b uuid := '22222222-2222-2222-2222-222222222222';
begin
  begin perform public.create_group_invite(v_group);
    raise exception 'smoke: aal1 create_group_invite allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
  begin perform public.revoke_group_invites(v_group);
    raise exception 'smoke: aal1 revoke_group_invites allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
  begin perform public.set_group_member_role(v_group, v_b, 'student');
    raise exception 'smoke: aal1 set_group_member_role allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
  begin perform public.remove_group_member(v_group, v_b);
    raise exception 'smoke: aal1 remove_group_member allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
  begin perform public.unban_group_member(v_group, v_b);
    raise exception 'smoke: aal1 unban_group_member allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
  begin perform public.ensure_own_group_admin_membership(v_group);
    raise exception 'smoke: aal1 ensure_own allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
  begin perform public.leave_study_group(v_group);
    raise exception 'smoke: aal1 leave_study_group allowed';
  exception when others then
    if sqlerrm not like '%MFA verification required%' then raise; end if; end;
end;
$$;
select pg_temp.act_as('11111111-1111-1111-1111-111111111111', 'aal2');
do $$
declare v_group uuid := (select value::uuid from smoke_state where key = 'group');
begin
  if public.ensure_own_group_admin_membership(v_group) <> 'admin' then
    raise exception 'smoke: aal2 ensure_own should return admin';
  end if;
  if length(public.create_group_invite(v_group)) <> 16 then
    raise exception 'smoke: aal2 create_group_invite should mint a code';
  end if;
end;
$$;

-- ------------------------------------------------------------------
-- Account deletion (the P0): C owns a solo group and a shared group,
-- deletes, shared group transfers to B, retry reports already_deleted.
-- ------------------------------------------------------------------
select pg_temp.act_as('33333333-3333-3333-3333-333333333333', 'aal1');
do $$
declare v jsonb;
begin
  v := public.create_study_group('C solo', '', '');
  insert into smoke_state values ('c_solo', v ->> 'group_id');
  v := public.create_study_group('C shared', '', '');
  insert into smoke_state values ('c_shared', v ->> 'group_id');
  insert into smoke_state values ('c_invite', v ->> 'invite_code');
end;
$$;
select pg_temp.act_as('22222222-2222-2222-2222-222222222222', 'aal1');
select public.join_study_group((select value from smoke_state where key = 'c_invite'));
select pg_temp.act_as('33333333-3333-3333-3333-333333333333', 'aal1');
do $$
declare v jsonb;
begin
  insert into public.messages(group_id, sender_id, body)
  values ((select value::uuid from smoke_state where key = 'c_shared'),
          '33333333-3333-3333-3333-333333333333', 'bye');
  v := public.delete_own_account();
  if (v ->> 'deleted')::boolean is not true then
    raise exception 'smoke: delete_own_account did not delete: %', v;
  end if;
  -- Idempotent retry with the still-valid token shape.
  v := public.delete_own_account();
  if (v ->> 'already_deleted')::boolean is not true then
    raise exception 'smoke: second delete must report already_deleted: %', v;
  end if;
end;
$$;
reset role;
do $$
begin
  if exists (select 1 from auth.users
             where id = '33333333-3333-3333-3333-333333333333') then
    raise exception 'smoke: C auth user survived deletion';
  end if;
  if exists (select 1 from public.study_groups
             where id = (select value::uuid from smoke_state where key = 'c_solo')) then
    raise exception 'smoke: C solo group survived deletion';
  end if;
  if not exists (
    select 1 from public.study_groups sg
    join public.group_members gm on gm.group_id = sg.id
    where sg.id = (select value::uuid from smoke_state where key = 'c_shared')
      and sg.created_by = '22222222-2222-2222-2222-222222222222'
      and gm.user_id = '22222222-2222-2222-2222-222222222222'
      and gm.role = 'admin'
  ) then
    raise exception 'smoke: shared group did not transfer to B as admin';
  end if;
  if exists (select 1 from public.messages
             where sender_id = '33333333-3333-3333-3333-333333333333') then
    raise exception 'smoke: C messages survived deletion';
  end if;
end;
$$;

-- Sole platform owner cannot delete; platform admin stats gate.
insert into public.platform_admins(user_id, role)
values ('11111111-1111-1111-1111-111111111111', 'owner');
set local role authenticated;
select pg_temp.act_as('11111111-1111-1111-1111-111111111111', 'aal2');
do $$
declare v jsonb;
begin
  v := public.account_deletion_preflight();
  if (v ->> 'ready')::boolean is not false
     or (v ->> 'sole_platform_owner')::boolean is not true then
    raise exception 'smoke: sole-owner preflight must refuse: %', v;
  end if;
  begin perform public.delete_own_account();
    raise exception 'smoke: sole owner deleted their account';
  exception when others then
    if sqlerrm not like '%Transfer platform ownership%' then raise; end if; end;
  v := public.admin_dashboard_stats();
  if (v ->> 'total_users')::integer < 4 then
    raise exception 'smoke: admin stats implausible: %', v;
  end if;
end;
$$;
select pg_temp.act_as('22222222-2222-2222-2222-222222222222', 'aal1');
do $$
begin
  begin perform public.admin_dashboard_stats();
    raise exception 'smoke: non-admin read platform stats';
  exception when others then
    if sqlerrm not like '%Admin access required%' then raise; end if; end;
  -- Atomic credit consume still works post-0031.
  if (public.consume_ai_request_units('assistant', 1) ->> 'allowed')::boolean is not true then
    raise exception 'smoke: consume_ai_request_units refused a fresh window';
  end if;
end;
$$;

reset role;
rollback;
