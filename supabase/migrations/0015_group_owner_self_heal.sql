-- Owner self-heal for study groups.
-- Group creation is already atomic (create_study_group RPC inserts the group,
-- the creator's admin membership and the invite in one transaction, and the
-- 0006 trigger also ensures creator membership). This migration covers any
-- legacy/partial state where a creator's membership row is missing, and lets
-- the room reconnect the verified creator without an invitation code.

-- Heal every existing creator whose admin membership is missing or demoted.
insert into public.group_members (group_id, user_id, role)
select g.id, g.created_by, 'admin'::public.group_role
from public.study_groups g
on conflict (group_id, user_id) do update set role = 'admin';

-- Called by the group room when the signed-in user has no membership row.
-- Only the group's creator can heal their own admin membership; everyone
-- else gets an exception and must join with an invitation code.
create or replace function public.ensure_own_group_admin_membership(p_group_id uuid)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_creator uuid;
begin
  if v_user is null then raise exception 'Sign in is required'; end if;
  select created_by into v_creator from public.study_groups where id = p_group_id;
  if v_creator is null then raise exception 'Group not found'; end if;
  if v_creator <> v_user then raise exception 'Only the group creator can reconnect as owner'; end if;
  insert into public.group_members (group_id, user_id, role)
  values (p_group_id, v_user, 'admin'::public.group_role)
  on conflict (group_id, user_id) do update set role = 'admin';
  return 'admin';
end;
$$;

revoke all on function public.ensure_own_group_admin_membership(uuid) from public, anon;
grant execute on function public.ensure_own_group_admin_membership(uuid) to authenticated;
