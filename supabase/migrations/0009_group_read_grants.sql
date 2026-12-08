-- Restore the minimum table privileges needed by the signed-in group list.
-- RLS continues to limit each row to groups the current user belongs to.
revoke all on table public.group_members, public.study_groups from anon;
grant select on table public.group_members, public.study_groups to authenticated;

