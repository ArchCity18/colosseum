-- Durable API idempotency keys (the last hardening item; renumbered
-- 0028 -> 0029 when the Eddy guide took 0028).
--
-- Apply AFTER 0028, BEFORE merging the client that calls these RPCs
-- if possible. The client degrades honestly pre-migration: if
-- claim_api_idempotency does not exist yet it falls back to the
-- Stage 3 in-memory guard (same-instance protection only), so
-- merging first does not break spend routes -- it just leaves the
-- cross-instance / restart double-charge window open until this
-- runs. Idempotent: safe to re-run.
--
-- Design:
--   * One row per (user, scope, key_hash). The raw Idempotency-Key
--     never reaches the database: the server sends SHA-256 hex.
--     Eddy approval keys are deterministic UUIDs derived from the
--     approval hash, so a double-tapped approval replays into the
--     same row and cannot charge twice.
--   * claim_api_idempotency is atomic: insert-or-inspect under the
--     unique constraint, with a fencing claim_token. States:
--       claimed    -- lease 15 minutes (longest route deadline is
--                     175s, so a live request never outlives it);
--                     a duplicate during the lease is refused
--                     duplicate_in_flight.
--       completed  -- retained 24 hours; a replay is refused
--                     duplicate_completed with the original HTTP
--                     status/code only. Response BODIES are never
--                     stored (they may contain document markdown).
--       failed     -- settle(false) releases the key: the next
--                     claim reclaims the row immediately, so an
--                     honest retry after a refunded failure runs.
--     An expired claimed/completed row is reclaimed by the next
--     claim with a fresh fencing token; the old token can no
--     longer settle (settle checks token + state + owner).
--   * settle_api_idempotency binds the outcome to the credit
--     reservation that paid for it (reservation_id, verified to
--     belong to the caller; a foreign/unknown id is dropped, not
--     trusted). Settling twice with the same token+outcome is a
--     no-op success (lost settle response); settling with a stale
--     token or a different outcome is refused.
--   * Abuse bound: at most 1000 unexpired rows per user. Credits
--     cap real spend far below that; the bound only stops row
--     flooding with unique keys. Expired rows are garbage-
--     collected opportunistically inside claim (own rows plus a
--     bounded global sweep via the expiry index).
--   * Owner + MFA: both RPCs are SECURITY DEFINER (the table has
--     no grants and no permissive policy), check auth.uid() and
--     mfa_satisfied() explicitly, and scope every statement to
--     auth.uid(). There is no parameter that can target another
--     account. Account deletion cascades via auth.users.
--
-- Rollback: drop the two functions and the table; the client
-- falls back to the in-memory guard automatically.

create table if not exists public.api_idempotency_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  scope text not null check (scope in (
    'agent', 'assistant', 'assistant-photo',
    'study-set', 'textbook', 'academic-extract'
  )),
  key_hash text not null check (key_hash ~ '^[0-9a-f]{64}$'),
  state text not null default 'claimed'
    check (state in ('claimed', 'completed', 'failed')),
  claim_token uuid not null default gen_random_uuid(),
  reservation_id uuid references public.ai_credit_reservations(id)
    on delete set null,
  response_status integer
    check (response_status is null
      or (response_status >= 100 and response_status <= 599)),
  response_code text
    check (response_code is null or response_code ~ '^[a-z0-9_]{1,64}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '15 minutes',
  unique (user_id, scope, key_hash)
);

alter table public.api_idempotency_keys enable row level security;
revoke all on table public.api_idempotency_keys
  from public, anon, authenticated;
-- No permissive policy: only the definer RPCs below touch it.
-- Restrictive MFA policy for consistency with 0019/0021.
drop policy if exists "mfa aal2 required when enrolled"
  on public.api_idempotency_keys;
create policy "mfa aal2 required when enrolled"
  on public.api_idempotency_keys as restrictive for all to authenticated
  using ((select public.mfa_satisfied()))
  with check ((select public.mfa_satisfied()));

create index if not exists api_idempotency_keys_expires_idx
  on public.api_idempotency_keys (expires_at);
create index if not exists api_idempotency_keys_user_idx
  on public.api_idempotency_keys (user_id, expires_at);

create or replace function public.claim_api_idempotency(
  p_scope text,
  p_key_hash text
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
    'study-set', 'textbook', 'academic-extract'
  ) then
    raise exception 'Unknown idempotency scope';
  end if;
  if p_key_hash is null or p_key_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid idempotency key hash';
  end if;

  -- Opportunistic GC: own expired rows, plus a bounded global
  -- sweep so abandoned rows from any account cannot accumulate.
  delete from public.api_idempotency_keys
  where user_id = target_user and expires_at <= now();
  delete from public.api_idempotency_keys
  where id in (
    select id from public.api_idempotency_keys
    where expires_at <= now()
    order by expires_at
    limit 200
  );

  -- Serialise claims for this user so the row cap and the
  -- inspect-then-reclaim path cannot race themselves.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('idempotency:' || target_user::text, 0)
  );

  select * into existing
  from public.api_idempotency_keys
  where user_id = target_user and scope = p_scope and key_hash = p_key_hash
  for update;

  if found then
    if existing.state = 'claimed' and existing.expires_at > now() then
      return pg_catalog.jsonb_build_object('state', 'duplicate_in_flight');
    end if;
    if existing.state = 'completed' and existing.expires_at > now() then
      return pg_catalog.jsonb_build_object(
        'state', 'duplicate_completed',
        'response_status', existing.response_status,
        'response_code', existing.response_code
      );
    end if;
    -- failed, or an expired claim/completion: reclaim in place
    -- with a fresh fencing token. The previous token is dead.
    update public.api_idempotency_keys
    set state = 'claimed',
        claim_token = new_token,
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
    (user_id, scope, key_hash, state, claim_token, expires_at)
  values
    (target_user, p_scope, p_key_hash, 'claimed', new_token,
     now() + interval '15 minutes')
  on conflict (user_id, scope, key_hash) do nothing;
  if not found then
    -- Lost an insert race against another session of the same
    -- user between the select and here (advisory lock makes this
    -- near-impossible; refuse as in-flight rather than guess).
    return pg_catalog.jsonb_build_object('state', 'duplicate_in_flight');
  end if;
  return pg_catalog.jsonb_build_object(
    'state', 'claimed', 'claim_token', new_token);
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
  p_reservation_id uuid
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
begin
  if target_user is null then
    raise exception 'Authentication required';
  end if;
  if not public.mfa_satisfied() then
    raise exception 'MFA verification required' using errcode = '42501';
  end if;
  if p_scope not in (
    'agent', 'assistant', 'assistant-photo',
    'study-set', 'textbook', 'academic-extract'
  ) then
    raise exception 'Unknown idempotency scope';
  end if;
  if p_key_hash is null or p_key_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid idempotency key hash';
  end if;
  if p_claim_token is null then
    raise exception 'Invalid claim token';
  end if;
  if p_outcome not in ('completed', 'failed') then
    raise exception 'Invalid idempotency outcome';
  end if;
  if p_response_status is not null
     and (p_response_status < 100 or p_response_status > 599) then
    raise exception 'Invalid response status';
  end if;
  if p_response_code is not null
     and p_response_code !~ '^[a-z0-9_]{1,64}$' then
    raise exception 'Invalid response code';
  end if;

  select * into existing
  from public.api_idempotency_keys
  where user_id = target_user and scope = p_scope and key_hash = p_key_hash
  for update;
  if not found then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'unknown_key');
  end if;

  -- Fencing: only the current claim token may settle. A stale
  -- token (lease expired, key reclaimed) settles nothing.
  if existing.claim_token <> p_claim_token then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'stale_token');
  end if;
  -- Idempotent settle retry: same token, same outcome already
  -- recorded (the first settle response was lost).
  if existing.state = p_outcome then
    return pg_catalog.jsonb_build_object('ok', true, 'already_settled', true);
  end if;
  if existing.state <> 'claimed' then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'already_settled');
  end if;

  -- Bind to the paying reservation only if it is really the
  -- caller's; a foreign or invented id is dropped, never trusted.
  if p_reservation_id is not null then
    select id into bound_reservation
    from public.ai_credit_reservations
    where id = p_reservation_id and user_id = target_user;
  end if;

  update public.api_idempotency_keys
  set state = p_outcome,
      reservation_id = bound_reservation,
      response_status = p_response_status,
      response_code = p_response_code,
      updated_at = now(),
      expires_at = case
        when p_outcome = 'completed' then now() + interval '24 hours'
        else now() + interval '1 hour'
      end
  where id = existing.id;
  return pg_catalog.jsonb_build_object('ok', true, 'already_settled', false);
end;
$$;

revoke all on function public.settle_api_idempotency(
  text, text, uuid, text, integer, text, uuid) from public, anon;
grant execute on function public.settle_api_idempotency(
  text, text, uuid, text, integer, text, uuid) to authenticated;

notify pgrst, 'reload schema';
