-- Bug-sweep hardening. Apply in Supabase SQL editor BEFORE merging the
-- accompanying PR (merging deploys code that calls leave/remove RPCs).

-- 1. Owner self-heal must not override a deliberate demotion: insert only
-- when no membership row exists; return the existing role otherwise.
create or replace function public.ensure_own_group_admin_membership(p_group_id uuid)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_creator uuid;
  v_role public.group_role;
begin
  if v_user is null then raise exception 'Sign in is required'; end if;
  select created_by into v_creator from public.study_groups where id = p_group_id;
  if v_creator is null then raise exception 'Group not found'; end if;
  if v_creator <> v_user then raise exception 'Only the group creator can reconnect as owner'; end if;
  insert into public.group_members (group_id, user_id, role)
  values (p_group_id, v_user, 'admin'::public.group_role)
  on conflict (group_id, user_id) do nothing;
  select role into v_role from public.group_members where group_id = p_group_id and user_id = v_user;
  return v_role::text;
end;
$$;
revoke all on function public.ensure_own_group_admin_membership(uuid) from public, anon;
grant execute on function public.ensure_own_group_admin_membership(uuid) to authenticated;

-- 2. Role changes: per-group lock (no concurrent zero-admin) and the
-- creator cannot be demoted by another admin.
create or replace function public.set_group_member_role(
  p_group_id uuid, p_user_id uuid, p_role public.group_role
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, auth, public, extensions, pg_temp
as $$
declare v_creator uuid;
begin
  if auth.uid() is null then raise exception 'Sign in is required'; end if;
  perform pg_advisory_xact_lock(hashtext(p_group_id::text));
  if public.group_role_for(p_group_id) is distinct from 'admin' then
    raise exception 'Only a group admin can change member roles';
  end if;
  select created_by into v_creator from public.study_groups where id = p_group_id;
  if p_user_id = v_creator and p_role <> 'admin' then
    raise exception 'The group creator stays an admin';
  end if;
  update public.group_members set role = p_role
  where group_id = p_group_id and user_id = p_user_id;
  if not found then raise exception 'That user is not a member of this group'; end if;
end;
$$;
revoke all on function public.set_group_member_role(uuid, uuid, public.group_role) from public, anon;
grant execute on function public.set_group_member_role(uuid, uuid, public.group_role) to authenticated;

-- 3. Leave / remove member, with last-admin and creator protection.
create or replace function public.leave_study_group(p_group_id uuid)
returns void language plpgsql security definer
set search_path = pg_catalog, auth, public, pg_temp as $$
declare v_creator uuid; v_admins int;
begin
  if auth.uid() is null then raise exception 'Sign in is required'; end if;
  perform pg_advisory_xact_lock(hashtext(p_group_id::text));
  select created_by into v_creator from public.study_groups where id = p_group_id;
  if v_creator = auth.uid() then raise exception 'The group creator cannot leave their own group'; end if;
  select count(*) into v_admins from public.group_members where group_id = p_group_id and role = 'admin';
  if v_admins <= 1 and exists (select 1 from public.group_members where group_id = p_group_id and user_id = auth.uid() and role = 'admin') then
    raise exception 'Promote another admin before leaving';
  end if;
  delete from public.group_members where group_id = p_group_id and user_id = auth.uid();
  if not found then raise exception 'You are not a member of this group'; end if;
end; $$;
revoke all on function public.leave_study_group(uuid) from public, anon;
grant execute on function public.leave_study_group(uuid) to authenticated;

create or replace function public.remove_group_member(p_group_id uuid, p_user_id uuid)
returns void language plpgsql security definer
set search_path = pg_catalog, auth, public, pg_temp as $$
declare v_creator uuid;
begin
  if auth.uid() is null then raise exception 'Sign in is required'; end if;
  perform pg_advisory_xact_lock(hashtext(p_group_id::text));
  if public.group_role_for(p_group_id) is distinct from 'admin' then
    raise exception 'Only a group admin can remove members';
  end if;
  select created_by into v_creator from public.study_groups where id = p_group_id;
  if p_user_id = v_creator then raise exception 'The group creator cannot be removed'; end if;
  delete from public.group_members where group_id = p_group_id and user_id = p_user_id;
  if not found then raise exception 'That user is not a member of this group'; end if;
end; $$;
revoke all on function public.remove_group_member(uuid, uuid) from public, anon;
grant execute on function public.remove_group_member(uuid, uuid) to authenticated;

-- 4. Google profiles: bootstrap from full_name/name too, backfill blanks.
create or replace function public.bootstrap_profile()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles(id, display_name)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'display_name',
                            new.raw_user_meta_data ->> 'full_name',
                            new.raw_user_meta_data ->> 'name', ''))
  on conflict (id) do nothing;
  return new;
end; $$;

update public.profiles p
set display_name = coalesce(u.raw_user_meta_data ->> 'display_name',
                            u.raw_user_meta_data ->> 'full_name',
                            u.raw_user_meta_data ->> 'name', p.display_name)
from auth.users u
where u.id = p.id and (p.display_name is null or btrim(p.display_name) = '');
