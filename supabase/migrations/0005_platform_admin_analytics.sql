-- Server-verified platform admin roles and aggregate-only platform analytics.
-- Grant the first owner manually in the Supabase SQL Editor after their account exists.

create table if not exists public.platform_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'admin' check (role in ('owner', 'admin')),
  granted_at timestamptz not null default now()
);

alter table public.platform_admins enable row level security;
revoke all on public.platform_admins from anon, authenticated;
grant select on public.platform_admins to authenticated;

drop policy if exists "admins can read own platform role" on public.platform_admins;
create policy "admins can read own platform role" on public.platform_admins
  for select to authenticated using (user_id = (select auth.uid()));

create or replace function public.admin_dashboard_stats()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_stats jsonb;
begin
  if v_user_id is null or not exists (
    select 1 from public.platform_admins pa
    where pa.user_id = v_user_id and pa.role in ('owner', 'admin')
  ) then
    raise exception 'Admin access required' using errcode = '42501';
  end if;

  select jsonb_build_object(
    'total_users', (select count(*)::integer from auth.users),
    'new_users_30d', (select count(*)::integer from auth.users where created_at >= now() - interval '30 days'),
    'active_users_7d', (select count(*)::integer from auth.users where last_sign_in_at >= now() - interval '7 days'),
    'active_users_30d', (select count(*)::integer from auth.users where last_sign_in_at >= now() - interval '30 days'),
    'total_groups', (select count(*)::integer from public.study_groups),
    'new_groups_30d', (select count(*)::integer from public.study_groups where created_at >= now() - interval '30 days'),
    'total_memberships', (select count(*)::integer from public.group_members),
    'total_messages', (select count(*)::integer from public.messages),
    'messages_7d', (select count(*)::integer from public.messages where created_at >= now() - interval '7 days'),
    'feedback_7d', (select count(*)::integer from public.messages where message_type = 'feedback' and created_at >= now() - interval '7 days'),
    'group_files', (select count(*)::integer from storage.objects where bucket_id = 'colosseum-resources'),
    'group_file_bytes', (select coalesce(sum(coalesce(nullif(metadata->>'size', '')::bigint, 0)), 0)::bigint from storage.objects where bucket_id = 'colosseum-resources'),
    'textbook_pdfs', (select count(*)::integer from storage.objects where bucket_id = 'colosseum-textbooks'),
    'textbook_bytes', (select coalesce(sum(coalesce(nullif(metadata->>'size', '')::bigint, 0)), 0)::bigint from storage.objects where bucket_id = 'colosseum-textbooks'),
    'academic_courses', (select count(*)::integer from public.academic_courses),
    'verified_academic_courses', (select count(*)::integer from public.academic_courses c join public.academic_terms t on t.id = c.term_id where t.status = 'verified'),
    'draft_academic_courses', (select count(*)::integer from public.academic_courses c join public.academic_terms t on t.id = c.term_id where t.status = 'draft'),
    'signups_by_day', (
      select coalesce(jsonb_agg(jsonb_build_object('day', to_char(days.day, 'YYYY-MM-DD'), 'count', daily.total) order by days.day), '[]'::jsonb)
      from generate_series(current_date - 13, current_date, interval '1 day') as days(day)
      cross join lateral (
        select count(*)::integer as total from auth.users u
        where u.created_at >= days.day::date and u.created_at < days.day::date + interval '1 day'
      ) daily
    ),
    'group_activity', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'name', recent.name,
        'members', recent.member_count,
        'messages_7d', recent.messages_7d,
        'last_message_at', recent.last_message_at
      ) order by recent.last_message_at desc nulls last, recent.created_at desc), '[]'::jsonb)
      from (
        select g.id, g.name, g.created_at,
          (select count(*)::integer from public.group_members gm where gm.group_id = g.id) as member_count,
          (select count(*)::integer from public.messages m where m.group_id = g.id and m.created_at >= now() - interval '7 days') as messages_7d,
          (select max(m.created_at) from public.messages m where m.group_id = g.id) as last_message_at
        from public.study_groups g
        limit 8
      ) recent
    )
  ) into v_stats;

  return v_stats;
end;
$$;

revoke all on function public.admin_dashboard_stats() from public, anon;
grant execute on function public.admin_dashboard_stats() to authenticated;
