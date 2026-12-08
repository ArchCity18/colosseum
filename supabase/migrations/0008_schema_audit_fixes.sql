-- Allow normal parent-group deletion to cascade through its members while
-- keeping the last-admin safeguard for direct membership changes.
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
  -- A group delete cascades into group_members through an internal FK trigger.
  -- That cascade must be allowed to remove the final admin row.
  if tg_op = 'DELETE' and pg_trigger_depth() > 1 then
    return old;
  end if;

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

revoke all on function public.protect_last_group_admin() from public, anon, authenticated;

-- Do not let shared-quiz participants retrieve answer keys before attempting
-- the quiz. Current quiz authoring/attempt flows are browser-local; clients
-- that read shared question rows must select only these non-answer columns.
revoke select on public.questions from public, anon, authenticated;
grant select (id, quiz_id, prompt, question_type, options, explanation, position)
  on public.questions to authenticated;

-- Message editing is not implemented in the UI. Keep chat posts immutable for
-- now so a client cannot rewrite sender_id or transfer a post into another
-- member-accessible group using the broad update policy from the initial schema.
drop policy if exists "authors or moderators update messages" on public.messages;
revoke update on public.messages from public, anon, authenticated;
