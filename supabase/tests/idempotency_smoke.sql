-- Durable idempotency smoke (migrations 0029-0031): claim,
-- duplicate in-flight/completed, payload conflict, partial-charge
-- settle terminal, released settle frees, fencing tokens, expiry
-- reclaim, cross-user isolation, foreign reservation dropped,
-- direct table access denied, MFA gate, RPC rate limits, old
-- unbound claim refuses. One transaction, rolled back,
-- re-runnable after a full replay (scripts/db-replay.sh).
-- ON_ERROR_STOP=1 fails on any expectation.

begin;

insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values
  ('d1111111-1111-1111-1111-111111111111', 'authenticated', 'authenticated',
   'idem-a@smoke.test', '', now(), '{}', '{"display_name":"IA"}', now(), now()),
  ('d2222222-2222-2222-2222-222222222222', 'authenticated', 'authenticated',
   'idem-b@smoke.test', '', now(), '{}', '{"display_name":"IB"}', now(), now());

-- B's reservation: A must not be able to bind it.
insert into public.ai_credit_reservations
  (id, user_id, feature, units, window_started_at)
values
  ('d3333333-3333-3333-3333-333333333333',
   'd2222222-2222-2222-2222-222222222222', 'assistant', 1, now());
-- A's own reservation: binding must stick.
insert into public.ai_credit_reservations
  (id, user_id, feature, units, window_started_at)
values
  ('d4444444-4444-4444-4444-444444444444',
   'd1111111-1111-1111-1111-111111111111', 'assistant', 1, now());

-- B enrols MFA: aal1 claim must be refused, aal2 allowed.
insert into auth.mfa_factors (
  id, user_id, friendly_name, factor_type, status, secret,
  created_at, updated_at
) values (
  'd5555555-5555-5555-5555-555555555555',
  'd2222222-2222-2222-2222-222222222222',
  'smoke', 'totp'::auth.factor_type, 'verified'::auth.factor_status,
  'smoke-secret', now(), now()
);

create function pg_temp.act_as_idem(p_user uuid, p_aal text) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    jsonb_build_object('sub', p_user, 'role', 'authenticated', 'aal', p_aal)::text,
    true);
end;
$$;
grant execute on function pg_temp.act_as_idem(uuid, text) to authenticated;

create temp table idem_state (key text primary key, value text) on commit drop;
grant all on table idem_state to authenticated;

set local role authenticated;
select pg_temp.act_as_idem('d1111111-1111-1111-1111-111111111111', 'aal1');

do $$
declare
  v jsonb;
  h text := repeat('a', 64);
  token uuid;
begin
  v := public.claim_api_idempotency('study-set', h, repeat('f', 64));
  if v ->> 'state' <> 'claimed' or (v ->> 'claim_token') is null then
    raise exception 'smoke: first claim failed: %', v;
  end if;
  token := (v ->> 'claim_token')::uuid;
  insert into idem_state values ('token1', token::text);

  v := public.claim_api_idempotency('study-set', h, repeat('f', 64));
  if v ->> 'state' <> 'duplicate_in_flight' then
    raise exception 'smoke: duplicate during lease not refused: %', v;
  end if;

  -- Same key hash, different scope: independent.
  v := public.claim_api_idempotency('textbook', h, repeat('f', 64));
  if v ->> 'state' <> 'claimed' then
    raise exception 'smoke: scope isolation failed: %', v;
  end if;

  -- Stale/wrong token settles nothing.
  v := public.settle_api_idempotency(
    'study-set', h, gen_random_uuid(), 'delivered', 200, 'ok', null, 1);
  if v ->> 'ok' <> 'false' or v ->> 'reason' <> 'stale_token' then
    raise exception 'smoke: stale token settled: %', v;
  end if;

  -- Settle completed binding B's reservation: dropped, not trusted.
  v := public.settle_api_idempotency(
    'study-set', h, token, 'delivered', 200, 'ok',
    'd3333333-3333-3333-3333-333333333333', 1);
  if v ->> 'ok' <> 'true' then
    raise exception 'smoke: settle completed failed: %', v;
  end if;

  -- Idempotent settle retry, same token + outcome.
  v := public.settle_api_idempotency(
    'study-set', h, token, 'delivered', 200, 'ok', null, 1);
  if v ->> 'ok' <> 'true' or v ->> 'already_settled' <> 'true' then
    raise exception 'smoke: settle retry not idempotent: %', v;
  end if;
  -- Opposite outcome with same token is refused.
  v := public.settle_api_idempotency(
    'study-set', h, token, 'released', 500, 'failed', null, 0);
  if v ->> 'ok' <> 'false' then
    raise exception 'smoke: outcome flip settled: %', v;
  end if;

  -- Replay within retention: status/code only.
  v := public.claim_api_idempotency('study-set', h, repeat('f', 64));
  if v ->> 'state' <> 'duplicate_completed'
     or (v ->> 'response_status')::int <> 200
     or v ->> 'response_code' <> 'ok' then
    raise exception 'smoke: completed replay wrong: %', v;
  end if;

  -- Validation: unknown scope and raw (unhashed) key refuse.
  begin
    perform public.claim_api_idempotency('not-a-scope', h, repeat('f', 64));
    raise exception 'smoke: unknown scope accepted';
  exception when others then
    if sqlerrm not like '%Unknown idempotency scope%' then raise; end if;
  end;
  begin
    perform public.claim_api_idempotency('agent', 'raw-key-not-a-hash', repeat('f', 64));
    raise exception 'smoke: raw key accepted';
  exception when others then
    if sqlerrm not like '%Invalid idempotency key hash%' then raise; end if;
  end;

  -- Direct table access is denied (RPC-only).
  begin
    perform count(*) from public.api_idempotency_keys;
    raise exception 'smoke: direct table read allowed';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;

-- Foreign reservation was dropped; check as owner of the data.
reset role;
do $$
begin
  if exists (
    select 1 from public.api_idempotency_keys
    where user_id = 'd1111111-1111-1111-1111-111111111111'
      and scope = 'study-set'
      and reservation_id is not null
  ) then
    raise exception 'smoke: foreign reservation was bound';
  end if;
  -- Expire the completed row: next claim must reclaim it.
  update public.api_idempotency_keys
  set expires_at = now() - interval '1 minute'
  where user_id = 'd1111111-1111-1111-1111-111111111111'
    and scope = 'study-set';
end;
$$;

set local role authenticated;
select pg_temp.act_as_idem('d1111111-1111-1111-1111-111111111111', 'aal1');
do $$
declare
  v jsonb;
  h text := repeat('a', 64);
  old_token uuid := (select value::uuid from idem_state where key = 'token1');
  new_token uuid;
begin
  v := public.claim_api_idempotency('study-set', h, repeat('f', 64));
  if v ->> 'state' <> 'claimed' then
    raise exception 'smoke: expired completion not reclaimed: %', v;
  end if;
  new_token := (v ->> 'claim_token')::uuid;
  if new_token = old_token then
    raise exception 'smoke: reclaim reused fencing token';
  end if;
  -- Old token is dead after reclaim.
  v := public.settle_api_idempotency(
    'study-set', h, old_token, 'delivered', 200, 'ok', null, 1);
  if v ->> 'reason' <> 'stale_token' then
    raise exception 'smoke: dead token settled after reclaim: %', v;
  end if;
  -- Failed settle releases immediately; own reservation binds.
  v := public.settle_api_idempotency(
    'study-set', h, new_token, 'released', 502, 'provider_error',
    'd4444444-4444-4444-4444-444444444444', 0);
  if v ->> 'ok' <> 'true' then
    raise exception 'smoke: failed settle refused: %', v;
  end if;
  v := public.claim_api_idempotency('study-set', h, repeat('f', 64));
  if v ->> 'state' <> 'claimed' then
    raise exception 'smoke: failed key not released for retry: %', v;
  end if;
end;
$$;

reset role;
do $$
begin
  -- The failed settle bound A's own reservation before reclaim
  -- cleared it; after reclaim reservation_id is null again.
  if exists (
    select 1 from public.api_idempotency_keys
    where user_id = 'd1111111-1111-1111-1111-111111111111'
      and scope = 'study-set' and state <> 'claimed'
  ) then
    raise exception 'smoke: reclaim state wrong';
  end if;
end;
$$;

-- Cross-user isolation + MFA gate for B.
set local role authenticated;
select pg_temp.act_as_idem('d2222222-2222-2222-2222-222222222222', 'aal1');
do $$
begin
  begin
    perform public.claim_api_idempotency('study-set', repeat('a', 64), repeat('f', 64));
    raise exception 'smoke: aal1 with verified factor claimed';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
select pg_temp.act_as_idem('d2222222-2222-2222-2222-222222222222', 'aal2');
do $$
declare v jsonb;
begin
  -- Same scope+hash as A, but B's own row: claimed, not duplicate.
  v := public.claim_api_idempotency('study-set', repeat('a', 64), repeat('f', 64));
  if v ->> 'state' <> 'claimed' then
    raise exception 'smoke: cross-user isolation failed: %', v;
  end if;
end;
$$;

-- Stage C (0031): payload binding, money outcomes, rate limits.
set local role authenticated;
select pg_temp.act_as_idem('d1111111-1111-1111-1111-111111111111', 'aal1');
do $$
declare
  v jsonb;
  h text := repeat('9', 64);
  token uuid;
begin
  v := public.claim_api_idempotency('assistant', h, repeat('1', 64));
  if v ->> 'state' <> 'claimed' then
    raise exception 'smoke: stage-c claim failed: %', v;
  end if;
  token := (v ->> 'claim_token')::uuid;
  -- Payload swap while in flight: conflict, not duplicate.
  v := public.claim_api_idempotency('assistant', h, repeat('2', 64));
  if v ->> 'state' <> 'payload_conflict' then
    raise exception 'smoke: payload swap not conflicted: %', v;
  end if;
  -- Partial charge stands: key stays terminal.
  v := public.settle_api_idempotency(
    'assistant', h, token, 'partial_charge_stands', 502, 'council_failed',
    null, 1);
  if v ->> 'ok' <> 'true' then
    raise exception 'smoke: partial settle refused: %', v;
  end if;
  v := public.claim_api_idempotency('assistant', h, repeat('1', 64));
  if v ->> 'state' <> 'duplicate_completed' then
    raise exception 'smoke: partial-charge key released: %', v;
  end if;
  v := public.claim_api_idempotency('assistant', h, repeat('2', 64));
  if v ->> 'state' <> 'payload_conflict' then
    raise exception 'smoke: payload swap after settle not conflicted: %', v;
  end if;
  -- Outcome flip with same token refused.
  v := public.settle_api_idempotency(
    'assistant', h, token, 'released', 200, 'ok', null, 0);
  if v ->> 'ok' <> 'false' then
    raise exception 'smoke: outcome flip settled: %', v;
  end if;
  -- Old two-argument (unbound) claim refuses.
  begin
    perform public.claim_api_idempotency('assistant', repeat('8', 64));
    raise exception 'smoke: unbound claim accepted';
  exception when others then
    if sqlerrm not like '%upgrade required%' then raise; end if;
  end;
  -- Rate bucket table is RPC-only.
  begin
    perform count(*) from public.api_rpc_rate_buckets;
    raise exception 'smoke: rate bucket read allowed';
  exception when insufficient_privilege then
    null;
  end;
  -- Internal rate function is not callable directly.
  begin
    perform public.rpc_rate_limit_hit(
      'd1111111-1111-1111-1111-111111111111', 'idempotency_claim', 90);
    raise exception 'smoke: internal rate function callable';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;

-- Saturate A's claim + consume buckets as owner; RPCs must refuse
-- with rate_limited and charge nothing.
reset role;
insert into public.api_rpc_rate_buckets
  (user_id, bucket, window_started_at, hits)
values
  ('d1111111-1111-1111-1111-111111111111', 'idempotency_claim',
   date_trunc('minute', now()), 90),
  ('d1111111-1111-1111-1111-111111111111', 'credit_consume',
   date_trunc('minute', now()), 90)
on conflict (user_id, bucket, window_started_at)
do update set hits = 90;
set local role authenticated;
select pg_temp.act_as_idem('d1111111-1111-1111-1111-111111111111', 'aal1');
do $$
declare v jsonb;
begin
  v := public.claim_api_idempotency(
    'assistant', repeat('7', 64), repeat('1', 64));
  if v ->> 'state' <> 'rate_limited' then
    raise exception 'smoke: claim rate limit not enforced: %', v;
  end if;
  v := public.consume_ai_request_units('assistant', 1);
  if v ->> 'allowed' <> 'false' or v ->> 'rate_limited' <> 'true' then
    raise exception 'smoke: consume rate limit not enforced: %', v;
  end if;
end;
$$;

rollback;
