-- Atomic per-account rate limits for Gemini-backed features.
-- Clients can consume their own quota but cannot read or edit the counters.

create table if not exists public.ai_request_windows (
  user_id uuid not null references auth.users(id) on delete cascade,
  feature text not null,
  window_started_at timestamptz not null,
  request_count integer not null default 0 check (request_count >= 0),
  primary key (user_id, feature, window_started_at)
);

alter table public.ai_request_windows enable row level security;
revoke all on public.ai_request_windows from public, anon, authenticated;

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
    when 'textbook_pdf' then 5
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
