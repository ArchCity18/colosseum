-- Eddy guide section: guideState (welcome-tour completed/dismissed/
-- offered, with tour version) joins the synced workspace (sync
-- schema v5), so finishing or dismissing Eddy's tour on one device
-- is remembered on every device. Same own-row RLS, same definer
-- CAS push with MFA gate and stamp clamping as 0027 -- only the
-- section allow-list grows, in the table check and in
-- push_workspace_section.
--
-- Numbering note: 0028 was earmarked for durable API idempotency
-- keys. The guide takes 0028 because it is the next migration
-- actually applied; durable idempotency is renumbered 0029.
--
-- Apply AFTER 0027, BEFORE merging the Stage 7 client if possible.
-- Without it the client keeps tour state on-device only and sync
-- reports unavailable for that section; every other section is
-- unaffected, and the tour still works. Account export already
-- includes all workspace sections, and account deletion cascades
-- workspace_sections, so guide state is exported and deleted with
-- the account with no further change. Idempotent: safe to re-run.

do $$
declare
  constraint_name text;
begin
  select conname into constraint_name
  from pg_catalog.pg_constraint
  where conrelid = 'public.workspace_sections'::regclass
    and contype = 'c'
    and pg_catalog.pg_get_constraintdef(oid) like '%section%agentAudit%';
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
        'confidenceLog', 'agentMemory', 'agentAudit', 'guideState'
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
security definer
set search_path = ''
as $$
declare
  target_user uuid := (select auth.uid());
  new_revision bigint;
  current_revision bigint;
  current_version integer;
  clamped_data jsonb;
  server_time text := pg_catalog.to_char(
    pg_catalog.now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
begin
  if target_user is null then
    raise exception 'Authentication required';
  end if;
  -- Definer functions bypass RLS, so the MFA gate the restrictive
  -- policy provided under the invoker form is checked explicitly.
  if not public.mfa_satisfied() then
    raise exception 'MFA required' using errcode = '42501';
  end if;
  if p_section not in (
    'chats', 'textbooks', 'groups', 'tasks', 'courses', 'resources',
    'decks', 'quizzes', 'results', 'academicSettings', 'programme',
    'assistantHistoryCollapsed', 'assistantStudyMode', 'documentMeta',
    'confidenceLog', 'agentMemory', 'agentAudit', 'guideState'
  ) then
    raise exception 'Unknown workspace section';
  end if;
  if p_data is null or pg_catalog.pg_column_size(p_data) > 8388608 then
    raise exception 'Workspace section is too large to sync';
  end if;
  if p_expected_revision is null or p_expected_revision < 0 then
    raise exception 'Invalid expected revision';
  end if;
  if p_schema_version is null or p_schema_version < 1 or p_schema_version > 100 then
    raise exception 'Invalid schema version';
  end if;
  if p_device_id is not null and pg_catalog.length(p_device_id) > 200 then
    raise exception 'Invalid device id';
  end if;

  clamped_data := public.clamp_workspace_stamps(p_data);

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
      'schema_version', current_version,
      'server_time', server_time
    );
  end if;

  if p_expected_revision = 0 then
    insert into public.workspace_sections
      (user_id, section, data, revision, device_id, schema_version, updated_at)
    values
      (target_user, p_section, clamped_data, 1, p_device_id, p_schema_version, pg_catalog.now())
    on conflict (user_id, section) do nothing
    returning revision into new_revision;
    if new_revision is not null then
      return pg_catalog.jsonb_build_object(
        'ok', true, 'revision', new_revision, 'server_time', server_time);
    end if;
  else
    update public.workspace_sections
    set data = clamped_data,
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
      return pg_catalog.jsonb_build_object(
        'ok', true, 'revision', new_revision, 'server_time', server_time);
    end if;
  end if;

  select revision, schema_version into current_revision, current_version
  from public.workspace_sections
  where user_id = target_user and section = p_section;
  return pg_catalog.jsonb_build_object(
    'ok', false,
    'conflict', true,
    'version_conflict', coalesce(current_version, 1) > p_schema_version,
    'revision', coalesce(current_revision, 0),
    'schema_version', coalesce(current_version, 1),
    'server_time', server_time
  );
end;
$$;

revoke all on function public.push_workspace_section(text, jsonb, bigint, text, integer)
  from public, anon;
grant execute on function public.push_workspace_section(text, jsonb, bigint, text, integer)
  to authenticated;

notify pgrst, 'reload schema';
