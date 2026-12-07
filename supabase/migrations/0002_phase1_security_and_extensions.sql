-- Phase 1 safety corrections. Forward-only; review and apply to a disposable
-- Supabase project before production. This migration does not alter user rows.

-- The initial schema declares vector(768) below, so enable pgvector before
-- creating document_chunks on fresh installs. Existing installs can safely run
-- CREATE EXTENSION IF NOT EXISTS here as well.
create schema if not exists extensions;
create extension if not exists vector with schema extensions;

-- Do not let authenticated clients enumerate every student's profile. Group
-- members can see profiles of other members in groups they share.
drop policy if exists "profiles readable by signed in users" on public.profiles;
create policy "users read own profile or group peers" on public.profiles
  for select to authenticated
  using (
    id = (select auth.uid())
    or exists (
      select 1
      from public.group_members mine
      join public.group_members peer on peer.group_id = mine.group_id
      where mine.user_id = (select auth.uid())
        and peer.user_id = profiles.id
    )
  );

-- Group creators must become admins through the trusted create-group workflow.
-- A client must never grant itself the admin role by inserting a membership.
drop policy if exists "admins add members" on public.group_members;
create policy "admins add members" on public.group_members
  for insert to authenticated
  with check (
    public.group_role_for(group_id) = 'admin'
    or (
      user_id = (select auth.uid()) and role = 'admin'
      and exists (
        select 1 from public.study_groups sg
        where sg.id = group_id and sg.created_by = (select auth.uid())
      )
      and not exists (select 1 from public.group_members gm where gm.group_id = group_id)
    )
  );

-- Keep memberships self-readable so initial group creation can insert the group
-- first and then use a trusted function (added with the group workflow) to add
-- its first administrator. No direct authenticated role updates are allowed.
drop policy if exists "admins manage members" on public.group_members;
drop policy if exists "admins update member membership" on public.group_members;
revoke update on public.group_members from authenticated;

-- Validate admin invariants for every mutation and avoid dereferencing NEW on
-- DELETE. The policy/revoke above restricts who can call the update path; this
-- trigger protects future privileged workflows too.
create or replace function public.protect_last_group_admin()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_group uuid;
  target_user uuid;
  target_role public.group_role;
begin
  if tg_op = 'DELETE' then
    target_group := old.group_id;
    target_user := old.user_id;
    target_role := old.role;
  else
    target_group := new.group_id;
    target_user := new.user_id;
    target_role := new.role;
  end if;

  if tg_op = 'INSERT' and target_role = 'admin'
     and not exists (
       select 1 from public.study_groups sg
       where sg.id = target_group and sg.created_by = target_user
     ) then
    raise exception 'Only the group creator can become its first administrator';
  end if;

  if tg_op in ('DELETE', 'UPDATE') and old.role = 'admin'
     and (tg_op = 'DELETE' or new.role <> 'admin' or new.group_id <> old.group_id or new.user_id <> old.user_id)
     and not exists (
       select 1 from public.group_members gm
       where gm.group_id = old.group_id
         and gm.role = 'admin'
         and gm.user_id <> old.user_id
     ) then
    raise exception 'A group must retain at least one administrator';
  end if;

  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

-- Restrict public execution of the trigger function.
revoke all on function public.protect_last_group_admin() from public, anon, authenticated;

-- Dashboard reads now rely on user's group membership. This index keeps that
-- authorization-scoped activity query efficient.
create index if not exists group_members_user_group_idx
  on public.group_members(user_id, group_id);

