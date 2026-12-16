-- Review hardening: transactional academic saves, invite revocation and
-- shorter invite lifetimes, group role management, quiz explanation privacy,
-- and a correctly ordered admin activity list.
-- Apply this migration BEFORE deploying the matching application code:
-- POST /api/academic-records and invite revocation call these functions.

-- 1. Save academic records atomically. SECURITY INVOKER (the default) keeps
-- row-level security in force for every row this function touches.
create or replace function public.save_academic_records(p_records jsonb)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_record jsonb;
  v_term_id uuid;
  v_saved integer := 0;
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if jsonb_typeof(p_records) <> 'array' or jsonb_array_length(p_records) > 500 then
    raise exception 'Records must be an array of at most 500 items';
  end if;

  for v_record in select value from jsonb_array_elements(p_records)
  loop
    insert into public.academic_terms (user_id, label, status)
    values (v_user, v_record ->> 'term', 'draft')
    on conflict (user_id, label) do update set label = excluded.label
    returning id into v_term_id;

    insert into public.academic_courses (
      user_id, term_id, client_id, code, name, credits, grade, grade_points,
      is_included, course_status
    ) values (
      v_user,
      v_term_id,
      v_record ->> 'id',
      coalesce(v_record ->> 'code', ''),
      v_record ->> 'course',
      (v_record ->> 'credits')::numeric,
      v_record ->> 'grade',
      (v_record ->> 'points')::numeric,
      coalesce((v_record ->> 'included')::boolean, true),
      coalesce(v_record ->> 'status', 'completed')
    )
    on conflict (user_id, client_id) do update set
      term_id = excluded.term_id,
      code = excluded.code,
      name = excluded.name,
      credits = excluded.credits,
      grade = excluded.grade,
      grade_points = excluded.grade_points,
      is_included = excluded.is_included,
      course_status = excluded.course_status;

    v_saved := v_saved + 1;
  end loop;

  return v_saved;
end;
$$;

revoke all on function public.save_academic_records(jsonb) from public, anon;
grant execute on function public.save_academic_records(jsonb) to authenticated;

-- 2. Shorter, smaller invites: 30 days and 100 uses instead of 90/500.
-- Existing outstanding invites are capped to the new limits.
update public.group_invites
set expires_at = least(expires_at, now() + interval '30 days'),
    max_uses = least(max_uses, 100)
where expires_at > now();

create or replace function public.create_study_group(p_name text, p_description text default '', p_course_code text default '')
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, auth, public, extensions, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_group uuid;
  v_code text;
  v_hash text;
  v_name text := btrim(coalesce(p_name, ''));
begin
  if v_user is null then raise exception 'Sign in is required'; end if;
  if length(v_name) < 2 or length(v_name) > 100 then raise exception 'Group name must be between 2 and 100 characters'; end if;
  if length(coalesce(p_description, '')) > 500 then raise exception 'Description is too long'; end if;
  if length(coalesce(p_course_code, '')) > 40 then raise exception 'Course code is too long'; end if;

  insert into public.study_groups(name, description, course_code, created_by)
  values (v_name, btrim(coalesce(p_description, '')), btrim(coalesce(p_course_code, '')), v_user)
  returning id into v_group;
  insert into public.group_members(group_id, user_id, role) values (v_group, v_user, 'admin')
  on conflict (group_id, user_id) do update set role = 'admin';

  loop
    v_code := upper(encode(gen_random_bytes(8), 'hex'));
    v_hash := encode(digest(v_code, 'sha256'), 'hex');
    exit when not exists (select 1 from public.group_invites where token_hash = v_hash);
  end loop;
  insert into public.group_invites(group_id, token_hash, created_by, expires_at, max_uses)
  values (v_group, v_hash, v_user, now() + interval '30 days', 100);

  return jsonb_build_object('group_id', v_group, 'invite_code', v_code);
end;
$$;

create or replace function public.create_group_invite(p_group_id uuid)
returns text
language plpgsql
security definer
set search_path = pg_catalog, auth, public, extensions, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_code text;
  v_hash text;
begin
  if v_user is null then raise exception 'Sign in is required'; end if;
  if public.group_role_for(p_group_id) is distinct from 'admin' then raise exception 'Only a group admin can create an invite'; end if;
  loop
    v_code := upper(encode(gen_random_bytes(8), 'hex'));
    v_hash := encode(digest(v_code, 'sha256'), 'hex');
    exit when not exists (select 1 from public.group_invites where token_hash = v_hash);
  end loop;
  insert into public.group_invites(group_id, token_hash, created_by, expires_at, max_uses)
  values (p_group_id, v_hash, v_user, now() + interval '30 days', 100);
  return v_code;
end;
$$;

revoke all on function public.create_study_group(text, text, text) from public, anon;
revoke all on function public.create_group_invite(uuid) from public, anon;
grant execute on function public.create_study_group(text, text, text) to authenticated;
grant execute on function public.create_group_invite(uuid) to authenticated;

-- 3. Let a group admin revoke every outstanding invite code at once.
create or replace function public.revoke_group_invites(p_group_id uuid)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, auth, public, extensions, pg_temp
as $$
declare
  v_revoked integer;
begin
  if auth.uid() is null then raise exception 'Sign in is required'; end if;
  if public.group_role_for(p_group_id) is distinct from 'admin' then
    raise exception 'Only a group admin can revoke invites';
  end if;
  update public.group_invites
  set expires_at = now(), uses = max_uses
  where group_id = p_group_id and expires_at > now() and uses < max_uses;
  get diagnostics v_revoked = row_count;
  return v_revoked;
end;
$$;

revoke all on function public.revoke_group_invites(uuid) from public, anon;
grant execute on function public.revoke_group_invites(uuid) to authenticated;

-- 4. Let a group admin promote/demote members. The last-admin trigger still
-- prevents a group from being left without an administrator.
create or replace function public.set_group_member_role(
  p_group_id uuid,
  p_user_id uuid,
  p_role public.group_role
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, auth, public, extensions, pg_temp
as $$
begin
  if auth.uid() is null then raise exception 'Sign in is required'; end if;
  if public.group_role_for(p_group_id) is distinct from 'admin' then
    raise exception 'Only a group admin can change member roles';
  end if;
  update public.group_members
  set role = p_role
  where group_id = p_group_id and user_id = p_user_id;
  if not found then
    raise exception 'That user is not a member of this group';
  end if;
end;
$$;

revoke all on function public.set_group_member_role(uuid, uuid, public.group_role) from public, anon;
grant execute on function public.set_group_member_role(uuid, uuid, public.group_role) to authenticated;

-- 5. Quiz explanations can reveal the answer, so participants must not be
-- able to read them before attempting the quiz (answer_key was already hidden).
revoke select on public.questions from public, anon, authenticated;
grant select (id, quiz_id, prompt, question_type, options, position)
  on public.questions to authenticated;

-- 6. Profile bootstrap must never fail account creation on a duplicate row.
create or replace function public.bootstrap_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles(id, display_name)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'display_name', ''))
  on conflict (id) do nothing;
  return new;
end;
$$;

-- 7. Indexes for the queries the app actually runs.
create index if not exists academic_courses_user_idx
  on public.academic_courses(user_id);
create index if not exists group_invites_group_expiry_idx
  on public.group_invites(group_id, expires_at);
create index if not exists message_reactions_message_idx
  on public.message_reactions(message_id);

-- 8. Admin activity: order before limiting, so "recent groups" are recent.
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
        order by last_message_at desc nulls last, g.created_at desc
        limit 8
      ) recent
    )
  ) into v_stats;

  return v_stats;
end;
$$;

revoke all on function public.admin_dashboard_stats() from public, anon;
grant execute on function public.admin_dashboard_stats() to authenticated;
