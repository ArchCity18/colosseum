-- Abuse quotas + atomic multi-credit AI charging.
--
-- Apply AFTER 0019 (the credit functions call public.mfa_satisfied())
-- and BEFORE deploying code that calls consume_ai_request_units /
-- refund_ai_request_units. The client falls back to the old staged
-- single-credit RPC if these functions are missing, so deploying
-- code first degrades to today's behaviour instead of breaking, but
-- the all-or-nothing guarantee only exists once this runs.
--
-- Quotas chosen to be far above honest student use and far below
-- scripted abuse; they are constants in the trigger functions, tune
-- there:
--   * study groups:  10 created per user per rolling 24 hours
--   * group messages: 30 sent per user per rolling 60 seconds
--   * storage:        300 objects and 500 MiB per uploader across
--                     colosseum-textbooks + colosseum-resources
--                     (the 50 MiB per-file bucket limit from
--                     0003/0004 is unchanged)
-- Existing data over a quota is untouched; the owner just cannot add
-- more until they delete some. Triggers fire for every insert path
-- (direct table insert, SECURITY DEFINER RPCs, storage API), keyed
-- on the row's owner field, so operator bulk imports are subject to
-- the same caps -- disable the trigger explicitly for a bulk job.
-- Each trigger takes a per-user advisory transaction lock before
-- counting, so concurrent inserts cannot race past the cap.

-- ------------------------------------------------------------------
-- 1. Group creation limit
-- ------------------------------------------------------------------
create or replace function public.enforce_group_creation_quota()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  recent_count integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('group-quota:' || new.created_by::text, 0)
  );
  select count(*) into recent_count
  from public.study_groups
  where created_by = new.created_by
    and created_at > pg_catalog.now() - interval '24 hours';
  if recent_count >= 10 then
    raise exception 'Group creation limit reached: at most 10 groups per day'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke all on function public.enforce_group_creation_quota() from public, anon, authenticated;

drop trigger if exists enforce_group_creation_quota_trigger on public.study_groups;
create trigger enforce_group_creation_quota_trigger
  before insert on public.study_groups
  for each row execute function public.enforce_group_creation_quota();

-- Index so the rolling-window count stays cheap as groups grow.
create index if not exists study_groups_created_by_created_idx
  on public.study_groups (created_by, created_at desc);

-- ------------------------------------------------------------------
-- 2. Message rate limit
-- ------------------------------------------------------------------
create or replace function public.enforce_message_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  recent_count integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('message-quota:' || new.sender_id::text, 0)
  );
  select count(*) into recent_count
  from public.messages
  where sender_id = new.sender_id
    and created_at > pg_catalog.now() - interval '60 seconds';
  if recent_count >= 30 then
    raise exception 'Message rate limit reached: at most 30 messages per minute'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke all on function public.enforce_message_rate_limit() from public, anon, authenticated;

drop trigger if exists enforce_message_rate_limit_trigger on public.messages;
create trigger enforce_message_rate_limit_trigger
  before insert on public.messages
  for each row execute function public.enforce_message_rate_limit();

create index if not exists messages_sender_created_idx
  on public.messages (sender_id, created_at desc);

-- ------------------------------------------------------------------
-- 3. Storage object count/size quota
--
-- Uploader identity comes from the path conventions the storage RLS
-- policies already enforce (0001/0003):
--   colosseum-textbooks:  <user_id>/<file>
--   colosseum-resources:  <group_id>/<user_id>/<file>
-- Objects in other buckets, or with a path that does not parse to a
-- user folder, are not counted here (bucket policies still apply).
-- Size comes from metadata->>'size', which the storage service sets
-- on upload; if it is ever absent the object still counts toward
-- the object cap but adds 0 bytes, so the size cap is best-effort
-- while the count cap is exact. INSERT only: the client never
-- upserts (upsert: false), and replacing your own file cannot grow
-- your footprint beyond that one object.
-- ------------------------------------------------------------------
create or replace function public.enforce_storage_quota()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  uploader text;
  object_count bigint;
  total_bytes bigint;
  new_bytes bigint;
begin
  uploader := case new.bucket_id
    when 'colosseum-textbooks' then (storage.foldername(new.name))[1]
    when 'colosseum-resources' then (storage.foldername(new.name))[2]
    else null
  end;
  if uploader is null or uploader = '' then
    return new;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('storage-quota:' || uploader, 0)
  );

  select count(*),
         coalesce(sum(case
           when o.metadata ->> 'size' ~ '^[0-9]+$'
           then (o.metadata ->> 'size')::bigint else 0 end), 0)
    into object_count, total_bytes
  from storage.objects o
  where (o.bucket_id = 'colosseum-textbooks'
          and (storage.foldername(o.name))[1] = uploader)
     or (o.bucket_id = 'colosseum-resources'
          and (storage.foldername(o.name))[2] = uploader);

  new_bytes := case
    when new.metadata ->> 'size' ~ '^[0-9]+$'
    then (new.metadata ->> 'size')::bigint else 0 end;

  if object_count >= 300 then
    raise exception 'Storage limit reached: at most 300 uploaded files per account'
      using errcode = 'P0001';
  end if;
  if total_bytes + new_bytes > 524288000 then -- 500 MiB
    raise exception 'Storage limit reached: at most 500 MiB of uploaded files per account'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke all on function public.enforce_storage_quota() from public, anon, authenticated;

drop trigger if exists enforce_storage_quota_trigger on storage.objects;
create trigger enforce_storage_quota_trigger
  before insert on storage.objects
  for each row execute function public.enforce_storage_quota();

-- ------------------------------------------------------------------
-- 4. Atomic multi-credit AI charging, with capped refunds
--
-- Limits are unchanged from 0017: assistant 40/hour,
-- textbook_pdf 12/hour, transcript_extract 8/hour, fixed hourly
-- windows in public.ai_request_windows.
--
-- consume_ai_request_units(feature, units) is all-or-nothing: either
-- the full unit count is charged in one locked step, or nothing is
-- charged and allowed=false. This closes the staged-charging race
-- where AI Council (3 credits) / Textbook Mode (2 credits) charged
-- 1 up front and the rest later, so concurrent requests near the
-- cap could each pass the gate and get a verdict/chapter for fewer
-- credits than the price.
--
-- On success it also records a reservation and returns its id.
-- refund_ai_request_units(feature, units, reservation_id) can only
-- refund against that reservation: same user, same feature, at most
-- the units that reservation charged and has not yet refunded, at
-- most the current window count, and only within 2 hours of the
-- charge. That cap is what makes a client-callable refund safe: the
-- reservation id is returned only to the server code that charged,
-- never to the browser, so a student cannot refund a generation
-- they actually received; calling consume+refund directly nets to
-- zero and buys nothing. Refunds land in the reservation's window,
-- so a generation that crosses the hour boundary refunds the old
-- window (which no longer matters) rather than minting credit in
-- the new one.
--
-- Both functions also check public.mfa_satisfied() (0019): these are
-- SECURITY DEFINER, so RLS restrictive policies do not gate them.
-- ------------------------------------------------------------------
create table if not exists public.ai_credit_reservations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  feature text not null,
  units integer not null check (units > 0),
  refunded_units integer not null default 0
    check (refunded_units >= 0 and refunded_units <= units),
  window_started_at timestamptz not null,
  created_at timestamptz not null default now()
);

alter table public.ai_credit_reservations enable row level security;
revoke all on table public.ai_credit_reservations from public, anon, authenticated;
-- No permissive policy: only the definer functions below touch it.
-- Restrictive MFA policy for consistency with 0019 (which ran before
-- this table existed); harmless while there are no grants.
drop policy if exists "mfa aal2 required when enrolled" on public.ai_credit_reservations;
create policy "mfa aal2 required when enrolled"
  on public.ai_credit_reservations as restrictive for all to authenticated
  using ((select public.mfa_satisfied()))
  with check ((select public.mfa_satisfied()));

create index if not exists ai_credit_reservations_user_created_idx
  on public.ai_credit_reservations (user_id, created_at desc);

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

  -- Fixed server-side quotas, identical to 0017. The caller cannot
  -- increase its own allowance, and units are bounded by the limit.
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

  window_start := pg_catalog.to_timestamp(
    floor(extract(epoch from now()) / 3600) * 3600
  );
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(target_user::text || ':' || p_feature || ':' || window_start::text, 0)
  );

  delete from public.ai_request_windows
  where user_id = target_user and window_started_at < now() - interval '2 days';
  delete from public.ai_credit_reservations
  where user_id = target_user and created_at < now() - interval '2 days';

  select request_count into current_count
  from public.ai_request_windows
  where user_id = target_user and feature = p_feature and window_started_at = window_start;

  -- All-or-nothing: not enough left for the full price, charge zero.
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

-- Returns how many units were actually refunded (0 when the
-- reservation is unknown, someone else's, expired, or exhausted).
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
  if p_units is null or p_units < 1 or p_reservation_id is null then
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

-- The single-credit RPCs from 0012/0017 stay for the features that
-- charge 1 (assistant single mode, study set, transcript), recreated
-- here only to add the MFA check that RLS cannot apply to definer
-- functions. Behaviour and limits are otherwise identical to 0017.
create or replace function public.consume_ai_request(p_feature text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  result jsonb;
begin
  result := public.consume_ai_request_units(p_feature, 1);
  return coalesce((result ->> 'allowed')::boolean, false);
end;
$$;

revoke all on function public.consume_ai_request(text) from public, anon;
grant execute on function public.consume_ai_request(text) to authenticated;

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
