-- Mandatory payload-bound idempotency + RPC rate limits
-- (red-team Stage C, findings 5 and 9).
--
-- Apply AFTER 0030 and BEFORE merging the Stage C client, in the
-- same sitting: the new client fails closed (503, no charge) if
-- these RPCs are missing, and the old two-argument claim below is
-- replaced with a stub that refuses, so old code also fails closed
-- (503) rather than downgrading to unbound keys during the window.
-- Idempotent: safe to re-run. Manual order + smoke:
-- docs/redteam-stage-c-idempotency-money.md.
--
-- What changes:
--   * api_idempotency_keys gains payload_hash (SHA-256 of the
--     canonical cost-relevant payload; raw payloads, document
--     content and secrets never reach the database),
--     settle_outcome (delivered / partial_charge_stands /
--     failed_charge_stands / released) and net_credits_charged.
--     Only 'released' (nothing charged net) frees a key; a partial
--     or gate charge that stands keeps the key terminal for 24h,
--     so a retry can never charge twice for one attempt.
--   * claim_api_idempotency(scope, key_hash, payload_hash):
--     same key + different payload (including a pre-0031 row with
--     no payload hash) -> 'payload_conflict' before any charge.
--     The old two-argument claim is stubbed to refuse.
--   * settle_api_idempotency(..., net_credits_charged) records the
--     money outcome; the old seven-argument settle is dropped.
--   * Direct-RPC hammering bound: per-user fixed-window rate
--     buckets (api_rpc_rate_buckets, RPC-only, no grants) checked
--     inside claim/settle/consume/refund/peek before locks, GC or
--     row work. Own-account only, as before, but database CPU/WAL/
--     lock abuse no longer scales unboundedly with accounts.
--     Limits are far above legitimate use (credits cap real spend
--     at 40+12+8/hour): claim 90/min, settle 180/min,
--     consume 90/min, refund 90/min, peek 600/min.
--   * GC is bounded: own expired rows capped per claim, global
--     sweep only under a try-lock and capped at 50 rows; credit
--     window/reservation cleanup capped at 100 rows per consume.
--     No scheduled job is required; expiry indexes bound the rest.
--   * refund_ai_request_units keeps its 0026 mfa_satisfied() check.
--     consume_ai_request (single-credit
--     wrapper, no longer called by the app) loses its authenticated
--     grant so direct callers cannot bypass the atomic path.
--
-- Rollback: re-apply 0030's functions and drop the new columns/
-- table; the Stage C client then fails closed (503) until the
-- client is also reverted. Rows with payload_hash set are harmless
-- to the old functions.

alter table public.api_idempotency_keys
  add column if not exists payload_hash text
    check (payload_hash is null or payload_hash ~ '^[0-9a-f]{64}$');
alter table public.api_idempotency_keys
  add column if not exists settle_outcome text
    check (settle_outcome is null or settle_outcome in (
      'delivered', 'partial_charge_stands',
      'failed_charge_stands', 'released'));
alter table public.api_idempotency_keys
  add column if not exists net_credits_charged integer
    check (net_credits_charged is null
      or (net_credits_charged >= 0 and net_credits_charged <= 40));

create table if not exists public.api_rpc_rate_buckets (
  user_id uuid not null references auth.users(id) on delete cascade,
  bucket text not null check (bucket in (
    'idempotency_claim', 'idempotency_settle',
    'credit_consume', 'credit_refund', 'credit_peek')),
  window_started_at timestamptz not null,
  hits integer not null default 0 check (hits >= 0),
  primary key (user_id, bucket, window_started_at)
);

alter table public.api_rpc_rate_buckets enable row level security;
revoke all on table public.api_rpc_rate_buckets
  from public, anon, authenticated;
drop policy if exists "mfa aal2 required when enrolled"
  on public.api_rpc_rate_buckets;
create policy "mfa aal2 required when enrolled"
  on public.api_rpc_rate_buckets as restrictive for all to authenticated
  using ((select public.mfa_satisfied()))
  with check ((select public.mfa_satisfied()));

-- Internal only: no grant to authenticated. SECURITY DEFINER RPCs
-- below call it as the function owner. Returns true when the hit
-- is within the per-minute limit.
create or replace function public.rpc_rate_limit_hit(
  p_user uuid,
  p_bucket text,
  p_limit integer
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  window_start timestamptz := pg_catalog.date_trunc('minute', now());
  current_hits integer;
begin
  insert into public.api_rpc_rate_buckets
    (user_id, bucket, window_started_at, hits)
  values (p_user, p_bucket, window_start, 1)
  on conflict (user_id, bucket, window_started_at)
  do update set hits = public.api_rpc_rate_buckets.hits + 1
  returning hits into current_hits;
  -- Bounded own-row cleanup; buckets are one row per user/minute.
  delete from public.api_rpc_rate_buckets
  where user_id = p_user
    and window_started_at < now() - interval '10 minutes';
  return current_hits <= p_limit;
end;
$$;

revoke all on function public.rpc_rate_limit_hit(uuid, text, integer)
  from public, anon, authenticated;

create or replace function public.claim_api_idempotency(
  p_scope text,
  p_key_hash text,
  p_payload_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_user uuid := (select auth.uid());
  existing public.api_idempotency_keys%rowtype;
  new_token uuid := gen_random_uuid();
  live_rows integer;
begin
  if target_user is null then
    raise exception 'Authentication required';
  end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  if p_scope not in (
    'agent', 'assistant', 'assistant-photo',
    'study-set', 'textbook', 'academic-extract', 'eddy-approval'
  ) then
    raise exception 'Unknown idempotency scope';
  end if;
  if p_key_hash is null or p_key_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid idempotency key hash';
  end if;
  if p_payload_hash is null or p_payload_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid idempotency payload hash';
  end if;

  if not public.rpc_rate_limit_hit(target_user, 'idempotency_claim', 90) then
    return pg_catalog.jsonb_build_object('state', 'rate_limited');
  end if;

  -- Bounded opportunistic GC: own expired rows capped, global
  -- sweep only when this claim wins the try-lock, capped at 50.
  delete from public.api_idempotency_keys
  where id in (
    select id from public.api_idempotency_keys
    where user_id = target_user and expires_at <= now()
    order by expires_at
    limit 100
  );
  if pg_catalog.pg_try_advisory_xact_lock(
    pg_catalog.hashtextextended('idempotency-gc', 0)
  ) then
    delete from public.api_idempotency_keys
    where id in (
      select id from public.api_idempotency_keys
      where expires_at <= now()
      order by expires_at
      limit 50
    );
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('idempotency:' || target_user::text, 0)
  );

  select * into existing
  from public.api_idempotency_keys
  where user_id = target_user and scope = p_scope and key_hash = p_key_hash
  for update;

  if found then
    if existing.state in ('claimed', 'completed')
       and existing.expires_at > now() then
      -- Payload binding: a live key may only ever replay the exact
      -- payload it was claimed with. Pre-0031 rows have no payload
      -- hash and therefore conflict rather than guess.
      if existing.payload_hash is distinct from p_payload_hash then
        return pg_catalog.jsonb_build_object('state', 'payload_conflict');
      end if;
      if existing.state = 'claimed' then
        return pg_catalog.jsonb_build_object('state', 'duplicate_in_flight');
      end if;
      return pg_catalog.jsonb_build_object(
        'state', 'duplicate_completed',
        'response_status', existing.response_status,
        'response_code', existing.response_code
      );
    end if;
    -- Released (failed) or expired: reclaim with a fresh fencing
    -- token and the new payload binding. The old token is dead.
    update public.api_idempotency_keys
    set state = 'claimed',
        claim_token = new_token,
        payload_hash = p_payload_hash,
        settle_outcome = null,
        net_credits_charged = null,
        reservation_id = null,
        response_status = null,
        response_code = null,
        updated_at = now(),
        expires_at = now() + interval '15 minutes'
    where id = existing.id;
    return pg_catalog.jsonb_build_object(
      'state', 'claimed', 'claim_token', new_token);
  end if;

  select count(*) into live_rows
  from public.api_idempotency_keys
  where user_id = target_user and expires_at > now();
  if live_rows >= 1000 then
    return pg_catalog.jsonb_build_object('state', 'rate_limited');
  end if;

  insert into public.api_idempotency_keys
    (user_id, scope, key_hash, payload_hash, state, claim_token, expires_at)
  values
    (target_user, p_scope, p_key_hash, p_payload_hash, 'claimed',
     new_token, now() + interval '15 minutes')
  on conflict (user_id, scope, key_hash) do nothing;
  if not found then
    return pg_catalog.jsonb_build_object('state', 'duplicate_in_flight');
  end if;
  return pg_catalog.jsonb_build_object(
    'state', 'claimed', 'claim_token', new_token);
end;
$$;

revoke all on function public.claim_api_idempotency(text, text, text)
  from public, anon;
grant execute on function public.claim_api_idempotency(text, text, text)
  to authenticated;

-- Old two-argument claim: refuse, never downgrade to an unbound
-- key. Old clients map this to 503 before charging.
create or replace function public.claim_api_idempotency(
  p_scope text,
  p_key_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'Idempotency upgrade required' using errcode = '55000';
end;
$$;

revoke all on function public.claim_api_idempotency(text, text)
  from public, anon;
grant execute on function public.claim_api_idempotency(text, text)
  to authenticated;

create or replace function public.settle_api_idempotency(
  p_scope text,
  p_key_hash text,
  p_claim_token uuid,
  p_outcome text,
  p_response_status integer,
  p_response_code text,
  p_reservation_id uuid,
  p_net_credits_charged integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_user uuid := (select auth.uid());
  existing public.api_idempotency_keys%rowtype;
  bound_reservation uuid;
  canonical_outcome text;
  mapped_state text;
begin
  if target_user is null then
    raise exception 'Authentication required';
  end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  if p_scope not in (
    'agent', 'assistant', 'assistant-photo',
    'study-set', 'textbook', 'academic-extract', 'eddy-approval'
  ) then
    raise exception 'Unknown idempotency scope';
  end if;
  if p_key_hash is null or p_key_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid idempotency key hash';
  end if;
  if p_claim_token is null then
    raise exception 'Invalid claim token';
  end if;
  canonical_outcome := case p_outcome
    when 'delivered' then 'delivered'
    when 'partial_charge_stands' then 'partial_charge_stands'
    when 'failed_charge_stands' then 'failed_charge_stands'
    when 'released' then 'released'
    when 'completed' then 'delivered'
    when 'failed' then 'released'
    else null
  end;
  if canonical_outcome is null then
    raise exception 'Invalid idempotency outcome';
  end if;
  mapped_state := case
    when canonical_outcome = 'released' then 'failed'
    else 'completed'
  end;
  if p_response_status is not null
     and (p_response_status < 100 or p_response_status > 599) then
    raise exception 'Invalid response status';
  end if;
  if p_response_code is not null
     and p_response_code !~ '^[a-z0-9_]{1,64}$' then
    raise exception 'Invalid response code';
  end if;
  if p_net_credits_charged is not null
     and (p_net_credits_charged < 0 or p_net_credits_charged > 40) then
    raise exception 'Invalid net credits charged';
  end if;

  if not public.rpc_rate_limit_hit(target_user, 'idempotency_settle', 180) then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'rate_limited');
  end if;

  select * into existing
  from public.api_idempotency_keys
  where user_id = target_user and scope = p_scope and key_hash = p_key_hash
  for update;
  if not found then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'unknown_key');
  end if;
  if existing.claim_token <> p_claim_token then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'stale_token');
  end if;
  if existing.state <> 'claimed' then
    -- Idempotent settle retry: same token, same money outcome.
    if existing.settle_outcome = canonical_outcome
       or (existing.settle_outcome is null
           and existing.state = mapped_state) then
      return pg_catalog.jsonb_build_object('ok', true, 'already_settled', true);
    end if;
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'already_settled');
  end if;

  if p_reservation_id is not null then
    select id into bound_reservation
    from public.ai_credit_reservations
    where id = p_reservation_id and user_id = target_user;
  end if;

  update public.api_idempotency_keys
  set state = mapped_state,
      settle_outcome = canonical_outcome,
      net_credits_charged = p_net_credits_charged,
      reservation_id = bound_reservation,
      response_status = p_response_status,
      response_code = p_response_code,
      updated_at = now(),
      expires_at = case
        when mapped_state = 'completed' then now() + interval '24 hours'
        else now() + interval '1 hour'
      end
  where id = existing.id;
  return pg_catalog.jsonb_build_object('ok', true, 'already_settled', false);
end;
$$;

revoke all on function public.settle_api_idempotency(
  text, text, uuid, text, integer, text, uuid, integer) from public, anon;
grant execute on function public.settle_api_idempotency(
  text, text, uuid, text, integer, text, uuid, integer) to authenticated;

drop function if exists public.settle_api_idempotency(
  text, text, uuid, text, integer, text, uuid);

-- Credit RPCs: 0021/0026 bodies plus rate limits and bounded GC.
-- Limits/quotas unchanged.
create or replace function public.consume_ai_request_units(p_feature text, p_units integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_user uuid := (select auth.uid());
  limit_count integer;
  window_start timestamptz;
  current_count integer;
  reservation_id uuid;
begin
  if target_user is null then
    raise exception 'Authentication required';
  end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  limit_count := case p_feature
    when 'assistant' then 40
    when 'textbook_pdf' then 12
    when 'transcript_extract' then 8
    else null
  end;
  if limit_count is null then
    raise exception 'Unknown AI feature';
  end if;
  if p_units is null or p_units < 1 or p_units > limit_count then
    raise exception 'Invalid credit units';
  end if;
  if not public.rpc_rate_limit_hit(target_user, 'credit_consume', 90) then
    return pg_catalog.jsonb_build_object(
      'allowed', false, 'reservation_id', null,
      'remaining', null, 'rate_limited', true);
  end if;

  window_start := pg_catalog.to_timestamp(
    floor(extract(epoch from now()) / 3600) * 3600
  );
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(target_user::text || ':' || p_feature || ':' || window_start::text, 0)
  );

  delete from public.ai_request_windows
  where ctid in (
    select ctid from public.ai_request_windows
    where user_id = target_user and window_started_at < now() - interval '2 days'
    limit 100
  );
  delete from public.ai_credit_reservations
  where ctid in (
    select ctid from public.ai_credit_reservations
    where user_id = target_user and created_at < now() - interval '2 days'
    limit 100
  );

  select request_count into current_count
  from public.ai_request_windows
  where user_id = target_user and feature = p_feature and window_started_at = window_start;

  if coalesce(current_count, 0) + p_units > limit_count then
    return pg_catalog.jsonb_build_object(
      'allowed', false,
      'reservation_id', null,
      'remaining', greatest(limit_count - coalesce(current_count, 0), 0)
    );
  end if;

  insert into public.ai_request_windows(user_id, feature, window_started_at, request_count)
  values (target_user, p_feature, window_start, p_units)
  on conflict (user_id, feature, window_started_at)
  do update set request_count = public.ai_request_windows.request_count + p_units;

  insert into public.ai_credit_reservations(user_id, feature, units, window_started_at)
  values (target_user, p_feature, p_units, window_start)
  returning id into reservation_id;

  return pg_catalog.jsonb_build_object(
    'allowed', true,
    'reservation_id', reservation_id,
    'remaining', limit_count - (coalesce(current_count, 0) + p_units)
  );
end;
$$;

revoke all on function public.consume_ai_request_units(text, integer) from public, anon;
grant execute on function public.consume_ai_request_units(text, integer) to authenticated;

create or replace function public.refund_ai_request_units(
  p_feature text,
  p_units integer,
  p_reservation_id uuid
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
  if not public.rpc_rate_limit_hit(target_user, 'credit_refund', 90) then
    return 0;
  end if;

  select * into reservation
  from public.ai_credit_reservations
  where id = p_reservation_id
    and user_id = target_user
    and feature = p_feature
    and created_at > now() - interval '2 hours'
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

revoke all on function public.refund_ai_request_units(text, integer, uuid) from public, anon;
grant execute on function public.refund_ai_request_units(text, integer, uuid) to authenticated;

create or replace function public.peek_ai_request(p_feature text)
returns table (
  feature text,
  credit_limit integer,
  used integer,
  remaining integer,
  window_started_at timestamptz,
  resets_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_user uuid := (select auth.uid());
  limit_count integer;
  window_start timestamptz;
  current_count integer;
begin
  if target_user is null then
    raise exception 'Authentication required';
  end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  limit_count := case p_feature
    when 'assistant' then 40
    when 'textbook_pdf' then 12
    when 'transcript_extract' then 8
    else null
  end;
  if limit_count is null then
    raise exception 'Unknown AI feature';
  end if;
  if not public.rpc_rate_limit_hit(target_user, 'credit_peek', 600) then
    return;
  end if;

  window_start := pg_catalog.to_timestamp(
    floor(extract(epoch from now()) / 3600) * 3600
  );

  select request_count into current_count
  from public.ai_request_windows
  where user_id = target_user and ai_request_windows.feature = p_feature
    and ai_request_windows.window_started_at = window_start;

  current_count := least(coalesce(current_count, 0), limit_count);

  return query select
    p_feature,
    limit_count,
    current_count,
    limit_count - current_count,
    window_start,
    window_start + interval '1 hour';
end;
$$;

revoke all on function public.peek_ai_request(text) from public, anon;
grant execute on function public.peek_ai_request(text) to authenticated;

-- Single-credit wrapper: the app charges atomically only. Direct
-- callers lose access so the staged path cannot be revived.
revoke all on function public.consume_ai_request(text)
  from public, anon, authenticated;

notify pgrst, 'reload schema';
