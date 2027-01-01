-- Stage 7 guide-section smoke: guideState pushes through the same
-- definer CAS RPC as every other section (migration 0028), unknown
-- sections still refuse, and the table check admits guideState.
-- One transaction, rolled back, re-runnable after a full replay
-- (scripts/db-replay.sh). ON_ERROR_STOP=1 fails on any expectation.

begin;

insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values
  ('c3333333-3333-3333-3333-333333333333', 'authenticated', 'authenticated',
   'guide@smoke.test', '', now(), '{}', '{"display_name":"Guide"}', now(), now());

create function pg_temp.act_as_guide(p_user uuid, p_aal text) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    jsonb_build_object('sub', p_user, 'role', 'authenticated', 'aal', p_aal)::text,
    true);
end;
$$;
grant execute on function pg_temp.act_as_guide(uuid, text) to authenticated;

set local role authenticated;
select pg_temp.act_as_guide('c3333333-3333-3333-3333-333333333333', 'aal1');

do $$
declare
  v jsonb;
begin
  v := public.push_workspace_section(
    'guideState',
    '{"schemaVersion":5,"value":{"status":"completed","version":1,
      "updatedAt":"2027-01-01T00:00:00.000Z"},
      "valueUpdatedAt":"2027-01-01T00:00:00.000Z"}'::jsonb,
    0, 'smoke-device', 5);
  if v ->> 'ok' <> 'true' or (v ->> 'revision')::bigint <> 1 then
    raise exception 'smoke: guideState push failed: %', v;
  end if;

  begin
    perform public.push_workspace_section(
      'notASection', '{"schemaVersion":5}'::jsonb, 0, 'smoke-device', 5);
    raise exception 'smoke: unknown section was accepted';
  exception when others then
    if sqlerrm not like '%Unknown workspace section%' then
      raise;
    end if;
  end;
end;
$$;

rollback;
