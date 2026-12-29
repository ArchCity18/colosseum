-- Agent sections: agentMemory (self-learning, consent-gated) and
-- agentAudit (actions/costs/approvals, no document content) join the
-- synced workspace (sync schema v4). Same own-row RLS, same CAS push,
-- same downgrade refusal as 0018/0022 -- only the section allow-list
-- grows, in the table check and in push_workspace_section.
--
-- Apply BEFORE merging/deploying the agent client. Without it the
-- client keeps agent memory/audit on-device only and sync reports
-- unavailable for those sections; every other section is unaffected.
-- Account export already includes all workspace sections, and account
-- deletion cascades workspace_sections, so agent memory/audit are
-- exported and deleted with the account with no further change.

do $$
declare
  constraint_name text;
begin
  select conname into constraint_name
  from pg_catalog.pg_constraint
  where conrelid = 'public.workspace_sections'::regclass
    and contype = 'c'
    and pg_catalog.pg_get_constraintdef(oid) like '%section%confidenceLog%';
  if constraint_name is not null then
    execute pg_catalog.format(
      'alter table public.workspace_sections drop constraint %I', constraint_name);
  end if;
  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conname = 'workspace_sections_section_check'
      and conrelid = 'public.workspace_sections'::regclass
  ) then
    alter table public.workspace_sections
      add constraint workspace_sections_section_check check (section in (
        'chats', 'textbooks', 'groups', 'tasks', 'courses', 'resources',
        'decks', 'quizzes', 'results', 'academicSettings', 'programme',
        'assistantHistoryCollapsed', 'assistantStudyMode', 'documentMeta',
        'confidenceLog', 'agentMemory', 'agentAudit'
      ));
  end if;
end;
$$;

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
    'confidenceLog', 'agentMemory', 'agentAudit'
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
