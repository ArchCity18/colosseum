-- Cross-device workspace sync.
--
-- Apply this in the Supabase SQL editor BEFORE merging/deploying the
-- matching code. The client fails honestly ("Sync unavailable — apply
-- update") and keeps working locally if this table does not exist yet,
-- but no sync happens until this migration runs.
--
-- Design: one row per (user, section). A section is one workspace key
-- (decks, chats, tasks, settings, ...), stored as a single jsonb payload
-- of { items, meta, tombstones } for list sections or
-- { value, valueUpdatedAt } for settings sections. The client merges
-- sections item-by-item (union by id, last-write-wins per item,
-- tombstones for deletions) and writes back through
-- push_workspace_section, which is a compare-and-swap on `revision`:
-- a push only lands if nobody else pushed that section since the
-- client last read it, otherwise the client re-reads, re-merges and
-- retries. That keeps two devices editing at once from silently
-- overwriting each other, without needing per-item tables.
--
-- Privacy: rows are private to their owner (RLS own-row policies for
-- every verb, no anon access). Deleting the auth user cascades and
-- removes the whole synced workspace, which is what the account
-- deletion-by-email flow relies on.

create table if not exists public.workspace_sections (
  user_id uuid not null references auth.users(id) on delete cascade,
  section text not null check (section in (
    'chats', 'textbooks', 'groups', 'tasks', 'courses', 'resources',
    'decks', 'quizzes', 'results', 'academicSettings', 'programme',
    'assistantHistoryCollapsed', 'assistantStudyMode', 'documentMeta',
    'confidenceLog'
  )),
  data jsonb not null,
  revision bigint not null default 1 check (revision >= 1),
  device_id text check (device_id is null or char_length(device_id) <= 128),
  updated_at timestamptz not null default now(),
  primary key (user_id, section),
  -- 8 MiB per section. The client checks the same bound before pushing
  -- and reports honestly instead of retrying a payload that can never
  -- land; this check is the server-side backstop.
  check (pg_column_size(data) <= 8388608)
);

alter table public.workspace_sections enable row level security;

revoke all on table public.workspace_sections from public, anon;
grant select, insert, update, delete on table public.workspace_sections to authenticated;

drop policy if exists "users read own workspace sections" on public.workspace_sections;
create policy "users read own workspace sections"
  on public.workspace_sections for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "users insert own workspace sections" on public.workspace_sections;
create policy "users insert own workspace sections"
  on public.workspace_sections for insert to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists "users update own workspace sections" on public.workspace_sections;
create policy "users update own workspace sections"
  on public.workspace_sections for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists "users delete own workspace sections" on public.workspace_sections;
create policy "users delete own workspace sections"
  on public.workspace_sections for delete to authenticated
  using (user_id = (select auth.uid()));

-- Compare-and-swap push for one section.
--
-- p_expected_revision = 0 means "I believe no row exists yet": insert,
-- or report a conflict if another device created it first.
-- p_expected_revision > 0 means "update only if the row is still at
-- this revision": update and increment, or report a conflict carrying
-- the current revision so the client can re-read, merge and retry.
--
-- Security invoker on purpose: the caller's own RLS policies apply, so
-- this function can never write another user's rows even if its body
-- had a bug. auth.uid() is still checked explicitly for a clear error.
-- Returns jsonb: {"ok": true, "revision": n} on success,
-- {"ok": false, "conflict": true, "revision": current} on conflict.
create or replace function public.push_workspace_section(
  p_section text,
  p_data jsonb,
  p_expected_revision bigint,
  p_device_id text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  target_user uuid := (select auth.uid());
  new_revision bigint;
  current_revision bigint;
begin
  if target_user is null then
    raise exception 'Authentication required';
  end if;
  if p_section not in (
    'chats', 'textbooks', 'groups', 'tasks', 'courses', 'resources',
    'decks', 'quizzes', 'results', 'academicSettings', 'programme',
    'assistantHistoryCollapsed', 'assistantStudyMode', 'documentMeta',
    'confidenceLog'
  ) then
    raise exception 'Unknown workspace section';
  end if;
  if p_data is null or pg_catalog.pg_column_size(p_data) > 8388608 then
    raise exception 'Workspace section is too large to sync';
  end if;
  if p_expected_revision is null or p_expected_revision < 0 then
    raise exception 'Invalid expected revision';
  end if;

  if p_expected_revision = 0 then
    insert into public.workspace_sections (user_id, section, data, revision, device_id, updated_at)
    values (target_user, p_section, p_data, 1, p_device_id, pg_catalog.now())
    on conflict (user_id, section) do nothing
    returning revision into new_revision;
    if new_revision is not null then
      return pg_catalog.jsonb_build_object('ok', true, 'revision', new_revision);
    end if;
  else
    update public.workspace_sections
    set data = p_data,
        revision = revision + 1,
        device_id = p_device_id,
        updated_at = pg_catalog.now()
    where user_id = target_user
      and section = p_section
      and revision = p_expected_revision
    returning revision into new_revision;
    if new_revision is not null then
      return pg_catalog.jsonb_build_object('ok', true, 'revision', new_revision);
    end if;
  end if;

  -- Conflict: someone else pushed first (or the row vanished). Report
  -- the current revision; the client re-reads, merges and retries.
  select revision into current_revision
  from public.workspace_sections
  where user_id = target_user and section = p_section;
  return pg_catalog.jsonb_build_object(
    'ok', false, 'conflict', true, 'revision', coalesce(current_revision, 0)
  );
end;
$$;

revoke all on function public.push_workspace_section(text, jsonb, bigint, text) from public, anon;
grant execute on function public.push_workspace_section(text, jsonb, bigint, text) to authenticated;

-- Realtime: let other signed-in devices hear about a push immediately
-- instead of waiting for the client's focus/interval pull. RLS applies
-- to realtime payloads, so a user only receives their own rows. The
-- client also pulls on focus, on reconnect and every 60s, so sync
-- still works if realtime is unavailable.
do $$
begin
  alter publication supabase_realtime add table public.workspace_sections;
exception
  when duplicate_object then null;
  when undefined_object then null;
end;
$$;
