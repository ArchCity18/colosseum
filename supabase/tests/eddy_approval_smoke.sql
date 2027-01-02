-- Eddy approval consumption smoke (migration 0030): scope
-- 'eddy-approval' claim, cross-tab duplicate in-flight/completed,
-- failed-settle release, fencing, cross-user isolation, MFA gate,
-- unknown scope still refused. One transaction, rolled back,
-- re-runnable after a full replay (scripts/db-replay.sh) or
-- standalone against a database where 0030 was just applied.
-- ON_ERROR_STOP=1 fails on any expectation.

begin;

insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values
  ('e1111111-1111-1111-1111-111111111111', 'authenticated', 'authenticated',
   'eddy-approval-a@smoke.test', '', now(), '{}', '{"display_name":"EA"}', now(), now()),
  ('e2222222-2222-2222-2222-222222222222', 'authenticated', 'authenticated',
   'eddy-approval-b@smoke.test', '', now(), '{}', '{"display_name":"EB"}', now(), now());

-- B enrols MFA: aal1 claim must be refused, aal2 allowed.
insert into auth.mfa_factors (
  id, user_id, friendly_name, factor_type, status, secret,
  created_at, updated_at
) values (
  'e5555555-5555-5555-5555-555555555555',
  'e2222222-2222-2222-2222-222222222222',
  'smoke', 'totp'::auth.factor_type, 'verified'::auth.factor_status,
  'smoke-secret', now(), now()
);

create function pg_temp.act_as_eddy(p_user uuid, p_aal text) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    jsonb_build_object('sub', p_user, 'role', 'authenticated', 'aal', p_aal)::text,
    true);
end;
$$;
grant execute on function pg_temp.act_as_eddy(uuid, text) to authenticated;

set local role authenticated;
select pg_temp.act_as_eddy('e1111111-1111-1111-1111-111111111111', 'aal1');

do $$
declare
  v jsonb;
  h text := repeat('b', 64);
  h2 text := repeat('c', 64);
  token uuid;
begin
  -- Tab 1 claims the local approval before executing.
  v := public.claim_api_idempotency('eddy-approval', h, repeat('f', 64));
  if v ->> 'state' <> 'claimed' or (v ->> 'claim_token') is null then
    raise exception 'smoke: eddy-approval claim failed: %', v;
  end if;
  token := (v ->> 'claim_token')::uuid;

  -- Tab 2 / second device, same approval: refused in-flight.
  v := public.claim_api_idempotency('eddy-approval', h, repeat('f', 64));
  if v ->> 'state' <> 'duplicate_in_flight' then
    raise exception 'smoke: cross-tab duplicate not refused: %', v;
  end if;

  -- Wrong fencing token settles nothing.
  v := public.settle_api_idempotency(
    'eddy-approval', h, gen_random_uuid(), 'delivered', 200, 'approved', null, 0);
  if v ->> 'ok' <> 'false' or v ->> 'reason' <> 'stale_token' then
    raise exception 'smoke: stale token settled: %', v;
  end if;

  -- Tab 1 executed and settles completed; replay is refused with
  -- status/code only, even after the client audit log evicts it.
  v := public.settle_api_idempotency(
    'eddy-approval', h, token, 'delivered', 200, 'approved', null, 0);
  if v ->> 'ok' <> 'true' then
    raise exception 'smoke: settle completed failed: %', v;
  end if;
  v := public.claim_api_idempotency('eddy-approval', h, repeat('f', 64));
  if v ->> 'state' <> 'duplicate_completed'
     or (v ->> 'response_status')::int <> 200
     or v ->> 'response_code' <> 'approved' then
    raise exception 'smoke: completed replay wrong: %', v;
  end if;

  -- Definite no-effect failure releases the same card for retry.
  v := public.claim_api_idempotency('eddy-approval', h2, repeat('f', 64));
  token := (v ->> 'claim_token')::uuid;
  v := public.settle_api_idempotency(
    'eddy-approval', h2, token, 'released', 200, 'released', null, 0);
  if v ->> 'ok' <> 'true' then
    raise exception 'smoke: failed settle refused: %', v;
  end if;
  v := public.claim_api_idempotency('eddy-approval', h2, repeat('f', 64));
  if v ->> 'state' <> 'claimed' then
    raise exception 'smoke: released approval not reclaimable: %', v;
  end if;

  -- The scope allowlist did not open up generally.
  begin
    perform public.claim_api_idempotency('eddy-approval-2', h, repeat('f', 64));
    raise exception 'smoke: unknown scope accepted';
  exception when others then
    if sqlerrm not like '%Unknown idempotency scope%' then raise; end if;
  end;

  -- Direct table access stays denied (RPC-only).
  begin
    perform count(*) from public.api_idempotency_keys;
    raise exception 'smoke: direct table read allowed';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;

-- Cross-user isolation + MFA gate for B.
select pg_temp.act_as_eddy('e2222222-2222-2222-2222-222222222222', 'aal1');
do $$
begin
  begin
    perform public.claim_api_idempotency('eddy-approval', repeat('b', 64), repeat('f', 64));
    raise exception 'smoke: aal1 with verified factor claimed';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
select pg_temp.act_as_eddy('e2222222-2222-2222-2222-222222222222', 'aal2');
do $$
declare v jsonb;
begin
  -- Same scope+hash as A, but B's own row: claimed, not duplicate.
  v := public.claim_api_idempotency('eddy-approval', repeat('b', 64), repeat('f', 64));
  if v ->> 'state' <> 'claimed' then
    raise exception 'smoke: cross-user isolation failed: %', v;
  end if;
end;
$$;

rollback;
