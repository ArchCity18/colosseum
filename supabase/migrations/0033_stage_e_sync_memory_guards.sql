-- Red-team Stage E: sync/memory server guards.
--
-- Apply AFTER 0032, BEFORE merging the Stage E client. The Stage E
-- client pushes schema v7 (consentEpoch + explicit-null clears);
-- without this migration the old RPC still accepts v7 (ceiling was
-- 100), so order is safe either way, but the guards below only
-- exist once applied. Idempotent: safe to re-run.
--
-- What changes in push_workspace_section (same definer/MFA/CAS/
-- clamp behaviour as 0027/0028):
--   1. Schema-version ceiling 100 -> 7 (the newest version any
--      shipped client writes), and the payload's own schemaVersion
--      must not exceed the claimed version. A direct-RPC caller can
--      no longer pin a section at version 100, read-only for every
--      real client forever. NOTE: future schema bumps must raise
--      this ceiling in the same migration that ships the client.
--   2. Aggregate quota: one account's sections together are capped
--      at 64 MiB (was 18 sections x 8 MiB = 144 MiB with no total).
--   3. agentMemory consent-epoch monotonicity: a push whose
--      consentEpoch is lower than the stored one is refused as a
--      conflict, so a stale device (or direct RPC) cannot resurrect
--      consent-off/forget even bypassing client merge. Legacy
--      payloads without an epoch count as epoch 0.
--   4. Value-section shape guards: agentMemory/programme/guideState
--      values must be object-or-null (null = explicit clear),
--      assistantHistoryCollapsed boolean-or-null, assistantStudyMode
--      string-or-null, academicSettings object-or-null. A corrupt
--      scalar can no longer be stored as the account copy.
--
-- Rollback: re-apply 0028's function definition.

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
  current_data jsonb;
  clamped_data jsonb;
  payload_version integer;
  aggregate_bytes bigint;
  new_epoch bigint;
  current_epoch bigint;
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
  if p_schema_version is null or p_schema_version < 1 or p_schema_version > 7 then
    raise exception 'Invalid schema version';
  end if;
  -- The payload must not claim a newer shape than the version
  -- argument (schema pinning through the payload instead).
  payload_version := case
    when pg_catalog.jsonb_typeof(p_data -> 'schemaVersion') = 'number'
     and (p_data ->> 'schemaVersion') ~ '^[0-9]{1,9}$'
      then (p_data ->> 'schemaVersion')::integer
    else 1
  end;
  if payload_version < 1 or payload_version > p_schema_version then
    raise exception 'Invalid schema version';
  end if;
  -- Value-section shape guards (null = explicit clear, allowed).
  if p_section in ('agentMemory', 'programme', 'guideState', 'academicSettings')
     and p_data ? 'value'
     and pg_catalog.jsonb_typeof(p_data -> 'value') not in ('object', 'null') then
    raise exception 'Invalid workspace section value';
  end if;
  if p_section = 'assistantHistoryCollapsed'
     and p_data ? 'value'
     and pg_catalog.jsonb_typeof(p_data -> 'value') not in ('boolean', 'null') then
    raise exception 'Invalid workspace section value';
  end if;
  if p_section = 'assistantStudyMode'
     and p_data ? 'value'
     and pg_catalog.jsonb_typeof(p_data -> 'value') not in ('string', 'null') then
    raise exception 'Invalid workspace section value';
  end if;
  -- Aggregate quota across the account's sections.
  select coalesce(pg_catalog.sum(pg_catalog.pg_column_size(data)), 0)
    into aggregate_bytes
  from public.workspace_sections
  where user_id = target_user and section <> p_section;
  if aggregate_bytes + pg_catalog.pg_column_size(p_data) > 67108864 then
    raise exception 'Workspace aggregate sync limit exceeded';
  end if;
  if p_device_id is not null and pg_catalog.length(p_device_id) > 200 then
    raise exception 'Invalid device id';
  end if;

  clamped_data := public.clamp_workspace_stamps(p_data);

  -- Downgrade refusal, checked before the revision CAS so an old
  -- client learns the real reason instead of retrying a conflict.
  select revision, schema_version, data
    into current_revision, current_version, current_data
  from public.workspace_sections
  where user_id = target_user and section = p_section;
  -- Consent-epoch monotonicity: forget/consent-off can never be
  -- overwritten by an older-epoch blob, whatever its stamps say.
  if p_section = 'agentMemory' and current_data is not null then
    current_epoch := case
      when pg_catalog.jsonb_typeof(current_data -> 'value' -> 'consentEpoch') = 'number'
       and (current_data -> 'value' ->> 'consentEpoch') ~ '^[0-9]{1,18}$'
        then (current_data -> 'value' ->> 'consentEpoch')::bigint
      else 0
    end;
    new_epoch := case
      when pg_catalog.jsonb_typeof(p_data -> 'value' -> 'consentEpoch') = 'number'
       and (p_data -> 'value' ->> 'consentEpoch') ~ '^[0-9]{1,18}$'
        then (p_data -> 'value' ->> 'consentEpoch')::bigint
      else 0
    end;
    if new_epoch < current_epoch then
      return pg_catalog.jsonb_build_object(
        'ok', false,
        'conflict', true,
        'epoch_conflict', true,
        'revision', current_revision,
        'schema_version', current_version,
        'server_time', server_time
      );
    end if;
  end if;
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
