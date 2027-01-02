-- Eddy approval consumption scope (Eddy audit fix Stage 3).
--
-- Apply AFTER 0029 and BEFORE merging the client that claims scope
-- 'eddy-approval' (POST /api/agent/approval), so local Eddy
-- approvals (create-tasks, memory) never hit the fail-closed
-- pre-migration path in production. If the client merges first,
-- nothing breaks silently: the claim route refuses with 503 and
-- the panel executes nothing until this runs; spend approvals
-- keep working through their downstream routes. Idempotent:
-- safe to re-run. Manual order + smoke: docs/eddy-audit-fix-stage3.md.
--
-- What changes, and only this:
--   * 'eddy-approval' joins the scope check constraint and the
--     scope allowlists inside claim/settle_api_idempotency.
--     The function bodies below are otherwise byte-identical to
--     0029 (generated from it; diff is the two scope lines).
--   * No new table, columns, grants or policies. A local approval
--     claim is one api_idempotency_keys row: SHA-256 of the
--     approval-derived key only, 15-minute claimed lease,
--     24-hour completed retention, failed settle releases for an
--     honest retry. No task/topic/correction text reaches the
--     database; response_status/code carry 200/'approved' or
--     200/'released' only.
--   * Owner + MFA unchanged: SECURITY DEFINER RPCs scoped to
--     auth.uid() with mfa_satisfied(); account deletion cascades.
--
-- Rollback: re-apply 0029's constraint + functions (the client
-- then fails closed on local approvals until restored). Existing
-- 'eddy-approval' rows must be deleted first or the narrower
-- constraint will refuse; they expire within 24 hours anyway.

do $$
declare
  existing_constraint text;
begin
  -- Drop whatever check constraint currently governs scope
  -- (0029 created it unnamed; re-runs find this file's named one).
  for existing_constraint in
    select conname
    from pg_catalog.pg_constraint
    where conrelid = 'public.api_idempotency_keys'::regclass
      and contype = 'c'
      and pg_catalog.pg_get_constraintdef(oid) like '%scope%'
  loop
    execute pg_catalog.format(
      'alter table public.api_idempotency_keys drop constraint %I',
      existing_constraint);
  end loop;
end;
$$;

alter table public.api_idempotency_keys
  add constraint api_idempotency_keys_scope_check
  check (scope in (
    'agent', 'assistant', 'assistant-photo',
    'study-set', 'textbook', 'academic-extract', 'eddy-approval'
  ));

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
    'study-set', 'textbook', 'academic-extract', 'eddy-approval'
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
