-- The 0006 creator trigger creates the creator's membership automatically.
-- Make the group RPC idempotent so it can safely confirm that same admin row.
create or replace function public.create_study_group(p_name text, p_description text default '', p_course_code text default '')
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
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

  insert into public.group_members(group_id, user_id, role)
  values (v_group, v_user, 'admin')
  on conflict (group_id, user_id) do update set role = 'admin';

  loop
    v_code := upper(encode(gen_random_bytes(8), 'hex'));
    v_hash := encode(digest(v_code, 'sha256'), 'hex');
    exit when not exists (select 1 from public.group_invites where token_hash = v_hash);
  end loop;
  insert into public.group_invites(group_id, token_hash, created_by, expires_at, max_uses)
  values (v_group, v_hash, v_user, now() + interval '90 days', 500);

  return jsonb_build_object('group_id', v_group, 'invite_code', v_code);
end;
$$;

revoke all on function public.create_study_group(text, text, text) from public, anon;
grant execute on function public.create_study_group(text, text, text) to authenticated;
