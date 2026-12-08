-- Shared study groups, live chat attachments, and message reactions.
-- All group content remains private to authenticated group members.

alter table public.study_groups
  add column if not exists course_code text not null default '';

alter table public.messages
  add column if not exists message_type text not null default 'chat',
  add column if not exists attachment_path text,
  add column if not exists attachment_name text,
  add column if not exists attachment_mime_type text,
  add column if not exists attachment_byte_size bigint;

alter table public.messages drop constraint if exists messages_body_check;
alter table public.messages drop constraint if exists messages_body_or_attachment_check;
alter table public.messages drop constraint if exists messages_message_type_check;
alter table public.messages drop constraint if exists messages_attachment_metadata_check;
alter table public.messages add constraint messages_body_or_attachment_check
  check ((length(body) between 1 and 10000) or attachment_path is not null);
alter table public.messages add constraint messages_message_type_check
  check (message_type in ('chat', 'feedback'));
alter table public.messages add constraint messages_attachment_metadata_check
  check (
    (attachment_path is null and attachment_name is null and attachment_mime_type is null and attachment_byte_size is null)
    or
    (attachment_path is not null and attachment_name is not null and attachment_mime_type in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp') and attachment_byte_size between 1 and 52428800)
  );

create table if not exists public.message_reactions (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.study_groups(id) on delete cascade,
  message_id uuid not null references public.messages(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  emoji text not null check (emoji in ('👍', '❤️', '💡')),
  created_at timestamptz not null default now(),
  unique (message_id, user_id, emoji)
);

create index if not exists messages_group_created_idx on public.messages(group_id, created_at desc);
create index if not exists message_reactions_group_idx on public.message_reactions(group_id, message_id);
alter table public.message_reactions enable row level security;

drop policy if exists "members read message reactions" on public.message_reactions;
create policy "members read message reactions" on public.message_reactions
  for select to authenticated using (public.is_group_member(group_id));
drop policy if exists "members react to group messages" on public.message_reactions;
create policy "members react to group messages" on public.message_reactions
  for insert to authenticated with check (
    user_id = (select auth.uid())
    and public.is_group_member(message_reactions.group_id)
    and exists (select 1 from public.messages m where m.id = message_reactions.message_id and m.group_id = message_reactions.group_id)
  );
drop policy if exists "members remove own reactions" on public.message_reactions;
create policy "members remove own reactions" on public.message_reactions
  for delete to authenticated using (user_id = (select auth.uid()) and public.is_group_member(group_id));
grant select, insert, delete on public.message_reactions to authenticated;

drop policy if exists "members send messages" on public.messages;
create policy "members send messages" on public.messages
  for insert to authenticated with check (
    public.is_group_member(group_id)
    and sender_id = (select auth.uid())
    and (attachment_path is null or attachment_path like (group_id::text || '/' || (select auth.uid())::text || '/%'))
  );

-- The existing private group resource bucket is also used for message files.
update storage.buckets
set allowed_mime_types = array[
  'application/pdf', 'text/plain', 'image/png', 'image/jpeg', 'image/webp',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation'
], file_size_limit = 52428800
where id = 'colosseum-resources';

-- Group creation and invite redemption are atomic, authenticated operations.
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
  insert into public.group_members(group_id, user_id, role) values (v_group, v_user, 'admin');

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

create or replace function public.create_group_invite(p_group_id uuid)
returns text
language plpgsql
security definer
set search_path = public, extensions, pg_temp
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
  values (p_group_id, v_hash, v_user, now() + interval '90 days', 500);
  return v_code;
end;
$$;

create or replace function public.join_study_group(p_invite_code text)
returns uuid
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_code text := regexp_replace(upper(coalesce(p_invite_code, '')), '[^A-F0-9]', '', 'g');
  v_hash text;
  v_invite public.group_invites%rowtype;
begin
  if v_user is null then raise exception 'Sign in is required'; end if;
  if length(v_code) <> 16 then raise exception 'Enter the 16-character invite code'; end if;
  v_hash := encode(digest(v_code, 'sha256'), 'hex');
  select * into v_invite from public.group_invites
  where token_hash = v_hash and expires_at > now() and uses < max_uses
  for update;
  if not found then raise exception 'That invite code is invalid or has expired'; end if;
  if exists (select 1 from public.group_members where group_id = v_invite.group_id and user_id = v_user) then
    return v_invite.group_id;
  end if;
  update public.group_invites set uses = uses + 1 where id = v_invite.id;
  insert into public.group_members(group_id, user_id, role) values (v_invite.group_id, v_user, 'student')
  on conflict (group_id, user_id) do nothing;
  return v_invite.group_id;
end;
$$;

revoke all on function public.create_study_group(text, text, text) from public, anon;
revoke all on function public.create_group_invite(uuid) from public, anon;
revoke all on function public.join_study_group(text) from public, anon;
grant execute on function public.create_study_group(text, text, text) to authenticated;
grant execute on function public.create_group_invite(uuid) to authenticated;
grant execute on function public.join_study_group(text) to authenticated;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'messages') then
      alter publication supabase_realtime add table public.messages;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'message_reactions') then
      alter publication supabase_realtime add table public.message_reactions;
    end if;
  end if;
end;
$$;
