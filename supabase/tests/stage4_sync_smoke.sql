-- Stage 4 sync-safety smoke tests: call push_workspace_section for
-- real after a full migration replay (scripts/db-replay.sh). One
-- transaction, rolled back, re-runnable. ON_ERROR_STOP=1 fails the
-- run on any raised expectation.
--
-- Proves: CAS insert/update/conflict, future-stamp clamping,
-- invalid-stamp dropping, server_time present, schema-version
-- ceiling + downgrade refusal, direct table writes denied for
-- authenticated (RPC-only), cross-account isolation, MFA aal1
-- denial for an enrolled user, 4-argument legacy form still works.
--
-- STATUS: see docs/engineering-hardening-stage4.md for where this
-- has actually executed; do not claim more than that records.

begin;

insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values
  ('a1111111-1111-1111-1111-111111111111', 'authenticated', 'authenticated',
   'sync-a@smoke.test', '', now(), '{}', '{"display_name":"Sync A"}', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', 'authenticated', 'authenticated',
   'sync-b@smoke.test', '', now(), '{}', '{"display_name":"Sync B"}', now(), now());

create function pg_temp.act_as(p_user uuid, p_aal text) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    jsonb_build_object('sub', p_user, 'role', 'authenticated', 'aal', p_aal)::text,
    true);
end;
$$;
grant execute on function pg_temp.act_as(uuid, text) to authenticated;

set local role authenticated;
select pg_temp.act_as('a1111111-1111-1111-1111-111111111111', 'aal1');

-- CAS insert with a far-future stamp: clamped to <= now + 5 minutes,
-- invalid stamp dropped, server_time returned.
do $$
declare
  v jsonb;
  stored jsonb;
begin
  v := public.push_workspace_section(
    'decks',
    '{"schemaVersion":4,"items":[{"id":"d1","title":"Deck"}],
      "meta":{"d1":"2030-01-01T00:00:00.000Z","bad":"not-a-date"},
      "tombstones":{"d0":"2030-01-01T00:00:00.000Z"}}'::jsonb,
    0, 'smoke-device', 4);
  if v ->> 'ok' <> 'true' or (v ->> 'revision')::bigint <> 1 then
    raise exception 'smoke: insert push failed: %', v;
  end if;
  if v ->> 'server_time' is null then
    raise exception 'smoke: server_time missing: %', v;
  end if;
  select data into stored from public.workspace_sections
   where user_id = 'a1111111-1111-1111-1111-111111111111' and section = 'decks';
  if (stored -> 'meta' ->> 'd1')::timestamptz > now() + interval '6 minutes' then
    raise exception 'smoke: future meta stamp not clamped: %', stored;
  end if;
  if (stored -> 'tombstones' ->> 'd0')::timestamptz > now() + interval '6 minutes' then
    raise exception 'smoke: future tombstone not clamped: %', stored;
  end if;
  if stored -> 'meta' ? 'bad' then
    raise exception 'smoke: invalid stamp not dropped: %', stored;
  end if;
end;
$$;

-- Stale revision conflicts instead of overwriting; correct revision wins.
do $$
declare v jsonb;
begin
  v := public.push_workspace_section(
    'decks', '{"schemaVersion":4,"items":[],"meta":{},"tombstones":{}}'::jsonb,
    0, 'smoke-device', 4);
  if v ->> 'ok' <> 'false' or v ->> 'conflict' <> 'true' then
    raise exception 'smoke: stale insert must conflict: %', v;
  end if;
  v := public.push_workspace_section(
    'decks',
    '{"schemaVersion":4,"items":[{"id":"d1","title":"Renamed"}],"meta":{},"tombstones":{}}'::jsonb,
    1, 'smoke-device', 4);
  if v ->> 'ok' <> 'true' or (v ->> 'revision')::bigint <> 2 then
    raise exception 'smoke: CAS update failed: %', v;
  end if;
  -- Downgrade refusal beats CAS.
  v := public.push_workspace_section(
    'decks', '{"schemaVersion":1,"items":[]}'::jsonb, 2, 'smoke-device', 1);
  if v ->> 'version_conflict' <> 'true' then
    raise exception 'smoke: downgrade must be refused: %', v;
  end if;
end;
$$;

-- Absurd schema version rejected outright.
do $$
begin
  begin
    perform public.push_workspace_section(
      'tasks', '{"items":[]}'::jsonb, 0, 'smoke-device', 100000);
    raise exception 'smoke: absurd schema version was accepted';
  exception when others then
    if sqlerrm like 'smoke:%' then raise; end if;
  end;
end;
$$;

-- Direct table writes are denied: RPC-only (CAS bypass closed).
do $$
begin
  begin
    update public.workspace_sections set data = '{"items":[]}'::jsonb
     where user_id = 'a1111111-1111-1111-1111-111111111111';
    raise exception 'smoke: direct update was allowed';
  exception when insufficient_privilege then
    null; -- expected
  end;
  begin
    insert into public.workspace_sections (user_id, section, data, revision)
    values ('a1111111-1111-1111-1111-111111111111', 'tasks', '{}'::jsonb, 1);
    raise exception 'smoke: direct insert was allowed';
  exception when insufficient_privilege then
    null;
  end;
  begin
    delete from public.workspace_sections
     where user_id = 'a1111111-1111-1111-1111-111111111111';
    raise exception 'smoke: direct delete was allowed';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;

-- Legacy 4-argument form still works (version 1 section).
do $$
declare v jsonb;
begin
  v := public.push_workspace_section(
    'tasks', '{"items":[{"id":"t1"}]}'::jsonb, 0, 'legacy-device');
  if v ->> 'ok' <> 'true' then
    raise exception 'smoke: legacy 4-arg push failed: %', v;
  end if;
end;
$$;

-- Cross-account isolation: B sees none of A's rows and B's push
-- writes only B's row.
select pg_temp.act_as('b2222222-2222-2222-2222-222222222222', 'aal1');
do $$
declare v jsonb; n integer;
begin
  select count(*) into n from public.workspace_sections;
  if n <> 0 then
    raise exception 'smoke: B can see % of A''s sections', n;
  end if;
  v := public.push_workspace_section(
    'decks', '{"schemaVersion":4,"items":[{"id":"bd1"}]}'::jsonb,
    0, 'b-device', 4);
  if v ->> 'ok' <> 'true' then
    raise exception 'smoke: B push failed: %', v;
  end if;
  select count(*) into n from public.workspace_sections
   where user_id = 'b2222222-2222-2222-2222-222222222222';
  if n <> 1 then
    raise exception 'smoke: B row count wrong: %', n;
  end if;
end;
$$;

-- MFA: enrolled user at aal1 is denied by the definer RPC; aal2 works.
reset role;
insert into auth.mfa_factors (
  id, user_id, friendly_name, factor_type, status, secret,
  created_at, updated_at
) values (
  'c3333333-3333-3333-3333-333333333333',
  'a1111111-1111-1111-1111-111111111111',
  'smoke', 'totp'::auth.factor_type, 'verified'::auth.factor_status, '',
  now(), now()
);
set local role authenticated;
select pg_temp.act_as('a1111111-1111-1111-1111-111111111111', 'aal1');
do $$
begin
  begin
    perform public.push_workspace_section(
      'tasks', '{"items":[]}'::jsonb, 1, 'smoke-device', 4);
    raise exception 'smoke: aal1 enrolled push was allowed';
  exception when insufficient_privilege then
    null; -- MFA required (42501)
  end;
end;
$$;
select pg_temp.act_as('a1111111-1111-1111-1111-111111111111', 'aal2');
do $$
declare v jsonb;
begin
  v := public.push_workspace_section(
    'tasks', '{"schemaVersion":4,"items":[{"id":"t1"}]}'::jsonb,
    1, 'smoke-device', 4);
  if v ->> 'ok' <> 'true' then
    raise exception 'smoke: aal2 push failed: %', v;
  end if;
end;
$$;

rollback;
