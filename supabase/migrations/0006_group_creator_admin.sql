-- Ensure every study-group creator is a group admin, including older groups
-- where the creator membership was missing or had a lower role.

insert into public.group_members (group_id, user_id, role)
select g.id, g.created_by, 'admin'::public.group_role
from public.study_groups g
on conflict (group_id, user_id) do update set role = 'admin';

create or replace function public.ensure_group_creator_is_admin()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.group_members (group_id, user_id, role)
  values (new.id, new.created_by, 'admin'::public.group_role)
  on conflict (group_id, user_id) do update set role = 'admin';
  return new;
end;
$$;

revoke all on function public.ensure_group_creator_is_admin() from public, anon, authenticated;

drop trigger if exists ensure_group_creator_is_admin_trigger on public.study_groups;
create trigger ensure_group_creator_is_admin_trigger
  after insert on public.study_groups
  for each row execute function public.ensure_group_creator_is_admin();
