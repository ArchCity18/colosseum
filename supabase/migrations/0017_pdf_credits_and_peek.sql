-- Raise the textbook-PDF quota from 5 to 12 credits/hour and let a signed-in
-- user read their own remaining credits without consuming any.
--
-- Why 12: a study set burns roughly 10-25k Gemini tokens and a textbook
-- chapter 15-35k (40-80k for a 60+ page chapter), so 12 credits is at most
-- ~6 chapters or 12 study sets an hour. The binding free-tier constraint is
-- Gemini requests per minute/day per Flash-Lite model, not raw tokens, and
-- the model fallback already spreads that across two buckets. 5/hour was
-- blocking normal batch use (two chapters + one study set) long before the
-- provider limit. Assistant (40/hour) and transcript (8/hour) are unchanged.
--
-- Apply this BEFORE merging/deploying the matching code: the credits
-- indicator calls peek_ai_request, which does not exist until this runs.
-- (The indicator fails honestly if it is missing, but the raised limit and
-- the live numbers both need this migration.)

-- Same function as 0012 with textbook_pdf 5 -> 12. Everything else identical.
create or replace function public.consume_ai_request(p_feature text)
returns boolean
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

  -- Fixed server-side quotas. The caller cannot increase its own allowance.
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
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(target_user::text || ':' || p_feature || ':' || window_start::text, 0)
  );

  delete from public.ai_request_windows
  where user_id = target_user and window_started_at < now() - interval '2 days';

  select request_count into current_count
  from public.ai_request_windows
  where user_id = target_user and feature = p_feature and window_started_at = window_start;

  if coalesce(current_count, 0) >= limit_count then
    return false;
  end if;

  insert into public.ai_request_windows(user_id, feature, window_started_at, request_count)
  values (target_user, p_feature, window_start, 1)
  on conflict (user_id, feature, window_started_at)
  do update set request_count = public.ai_request_windows.request_count + 1;

  return true;
end;
$$;

revoke all on function public.consume_ai_request(text) from public, anon;
grant execute on function public.consume_ai_request(text) to authenticated;

-- Read-only peek at the caller's own current window. Security definer is
-- required because clients have no grant on ai_request_windows; safety comes
-- from filtering strictly to auth.uid() — there is no user parameter to
-- abuse, and this function never inserts, updates, or deletes, so checking
-- your balance can never spend a credit or reset a window.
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
