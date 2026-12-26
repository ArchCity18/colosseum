-- Workspace sync schema versioning.
--
-- Until now workspace_sections payloads had no version: every client
-- assumed it understood every payload, so a future payload-shape
-- change would let an old client merge (and push back) data it only
-- half-understood, silently dropping fields the new shape added.
--
-- Version 1 is the shape that exists today (migration 0018). This
-- migration:
--   * adds schema_version to workspace_sections, default 1, so every
--     existing row is version 1 without a backfill;
--   * teaches push_workspace_section to record the caller's payload
--     version and to REFUSE a downgrade: a push whose version is
--     older than the stored row's version returns
--     {ok:false, version_conflict:true, schema_version:<stored>}
--     and writes nothing, whatever revision it expected;
--   * keeps the old 4-argument signature working for already-deployed
--     clients, treating them as version 1 -- which means an old
--     client can still sync version-1 sections, and is refused
--     (honestly, as a conflict it retries then reports) only for a
--     section a newer client has since upgraded;
--   * adds a trigger so direct table writes (the own-row RLS
--     policies allow insert/update) cannot lower schema_version
--     either, bypassing the RPC guard.
--
-- Client contract (src/lib/workspace-sync.ts, provider): payloads
-- carry schemaVersion inside the jsonb as well as in the column, so
-- version detection works even before this migration is applied.
-- A client that sees a section newer than it understands treats that
-- section as read-only: it does not merge it into the local
-- workspace, does not push over it, keeps local edits queued, syncs
-- every other section normally, and shows an "update needed"
-- status. Older payloads merge as before and are upgraded to the
-- current version on the next push.
--
-- Apply before deploying the matching client if possible; the client
-- also works without it (payload-carried version, 4-argument RPC
-- fallback), it just cannot see the column or get the server-side
-- downgrade refusal.

alter table public.workspace_sections
  add column if not exists schema_version integer not null default 1;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conname = 'workspace_sections_schema_version_check'
      and conrelid = 'public.workspace_sections'::regclass
  ) then
    alter table public.workspace_sections
      add constraint workspace_sections_schema_version_check
      check (schema_version >= 1);
  end if;
end;
$$;

-- Downgrade guard for every write path, RPC or direct.
create or replace function public.protect_workspace_section_version()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.schema_version < old.schema_version then
    raise exception 'Workspace section schema version cannot be downgraded'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke all on function public.protect_workspace_section_version() from public, anon, authenticated;

drop trigger if exists protect_workspace_section_version_trigger on public.workspace_sections;
create trigger protect_workspace_section_version_trigger
  before update of schema_version on public.workspace_sections
  for each row execute function public.protect_workspace_section_version();

-- Compare-and-swap push, now version-aware. Security invoker as in
-- 0018: the caller's own-row RLS (including the 0019 restrictive MFA
-- policy) applies to every write.
create or replace function public.push_workspace_section(
  p_section text,
  p_data jsonb,
  p_expected_revision bigint,
  p_device_id text,
  p_schema_version integer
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
  current_version integer;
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
  if p_schema_version is null or p_schema_version < 1 then
    raise exception 'Invalid schema version';
  end if;

  -- Downgrade refusal, checked before the revision CAS so an old
  -- client learns the real reason instead of retrying a conflict.
  select revision, schema_version into current_revision, current_version
  from public.workspace_sections
  where user_id = target_user and section = p_section;
  if current_version is not null and p_schema_version < current_version then
    return pg_catalog.jsonb_build_object(
      'ok', false,
      'version_conflict', true,
      'revision', current_revision,
      'schema_version', current_version
    );
  end if;

  if p_expected_revision = 0 then
    insert into public.workspace_sections
      (user_id, section, data, revision, device_id, schema_version, updated_at)
    values
      (target_user, p_section, p_data, 1, p_device_id, p_schema_version, pg_catalog.now())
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
        schema_version = p_schema_version,
        updated_at = pg_catalog.now()
    where user_id = target_user
      and section = p_section
      and revision = p_expected_revision
      and schema_version <= p_schema_version
    returning revision into new_revision;
    if new_revision is not null then
      return pg_catalog.jsonb_build_object('ok', true, 'revision', new_revision);
    end if;
  end if;

  -- Conflict: someone else pushed first (or the row vanished, or it
  -- was upgraded past this client's version between the check above
  -- and the update). Report current revision and version; the
  -- client re-reads, and either re-merges/retries or goes read-only
  -- for that section.
  select revision, schema_version into current_revision, current_version
  from public.workspace_sections
  where user_id = target_user and section = p_section;
  return pg_catalog.jsonb_build_object(
    'ok', false,
    'conflict', true,
    'version_conflict', coalesce(current_version, 1) > p_schema_version,
    'revision', coalesce(current_revision, 0),
    'schema_version', coalesce(current_version, 1)
  );
end;
$$;

revoke all on function public.push_workspace_section(text, jsonb, bigint, text, integer) from public, anon;
grant execute on function public.push_workspace_section(text, jsonb, bigint, text, integer) to authenticated;

-- Backwards compatibility: clients deployed before versioning call
-- the 4-argument form. They are version 1 by definition. Delegating
-- (instead of keeping the 0018 body) means they get the downgrade
-- refusal for upgraded sections instead of silently overwriting
-- newer data with a payload shape they do not understand.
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
begin
  return public.push_workspace_section(
    p_section, p_data, p_expected_revision, p_device_id, 1
  );
end;
$$;

revoke all on function public.push_workspace_section(text, jsonb, bigint, text) from public, anon;
grant execute on function public.push_workspace_section(text, jsonb, bigint, text) to authenticated;
