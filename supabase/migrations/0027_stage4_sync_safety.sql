-- Stage 4 sync safety: RPC-only workspace writes, server-side stamp
-- clamping, server time for client clock correction.
--
-- Numbering note: the Stage 3 doc earmarked 0027 for durable API
-- idempotency keys. Stage 4 (this migration) takes 0027 because it
-- is the next migration actually applied; durable idempotency is
-- renumbered 0028. Apply AFTER 0026, BEFORE merging the Stage 4
-- client if possible. The Stage 4 client also works pre-migration
-- (client-side clamp + updated_at offset learning, no server_time),
-- and pre-Stage-4 clients keep working post-migration: they already
-- write only through push_workspace_section (4- or 5-argument form),
-- never directly to the table.
--
-- What changes:
--   1. push_workspace_section becomes SECURITY DEFINER with an
--      explicit auth.uid() scope and mfa_satisfied() check (the
--      Stage 2 pattern for definer RPCs). Every statement is scoped
--      user_id = auth.uid(); there is no parameter that can target
--      another account.
--   2. Direct insert/update/delete on workspace_sections is revoked
--      from authenticated and the write policies are dropped, so
--      the revision CAS can no longer be bypassed by the row owner
--      writing around the RPC (Stage 2 residual, Stage 1 P1-3).
--      Select stays: pull, realtime and account export read own
--      rows under RLS + the restrictive MFA policy. Account
--      deletion is a definer RPC / cascade and is unaffected.
--   3. Stamps in the payload (meta, tombstones, valueUpdatedAt)
--      further than 5 minutes ahead of server time are clamped to
--      server-now + 5 minutes, and unparseable stamps are dropped.
--      A fast device clock can therefore win LWW conflicts for at
--      most the skew window, never forever (Stage 1 P2-11).
--   4. Every return carries server_time so clients can correct
--      their stamp clock (hybrid-logical-clock lite in the client).
--   5. Schema-version ceiling (<= 100) and device_id length bound:
--      a corrupt/hostile client cannot pin a section read-only for
--      every future client with an absurd version claim.
--
-- Rollback: re-grant insert/update and recreate the 0025 invoker
-- function. No data is rewritten by this migration itself; clamping
-- applies to payloads as they are pushed.

-- Clamp/drop stamps in one payload. Internal: called only by the
-- definer push function (runs as owner), execute revoked from all.
create or replace function public.clamp_workspace_stamps(p_data jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  result jsonb := p_data;
  ceiling timestamptz := pg_catalog.now() + interval '5 minutes';
  ceiling_text text := pg_catalog.to_char(
    ceiling at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  map_key text;
  entry record;
  cleaned jsonb;
  stamp timestamptz;
begin
  if result is null or pg_catalog.jsonb_typeof(result) <> 'object' then
    return result;
  end if;
  foreach map_key in array array['meta', 'tombstones'] loop
    if pg_catalog.jsonb_typeof(result -> map_key) = 'object' then
      cleaned := '{}'::jsonb;
      for entry in
        select key, value from pg_catalog.jsonb_each_text(result -> map_key)
      loop
        begin
          stamp := entry.value::timestamptz;
        exception when others then
          continue; -- unparseable stamp: drop it, keep the item
        end;
        cleaned := cleaned || pg_catalog.jsonb_build_object(
          entry.key,
          case when stamp > ceiling then ceiling_text else entry.value end
        );
      end loop;
      result := pg_catalog.jsonb_set(result, array[map_key], cleaned);
    end if;
  end loop;
  if result ? 'valueUpdatedAt' then
    begin
      stamp := (result ->> 'valueUpdatedAt')::timestamptz;
      if stamp > ceiling then
        result := pg_catalog.jsonb_set(
          result, array['valueUpdatedAt'], pg_catalog.to_jsonb(ceiling_text));
      end if;
    exception when others then
      result := result - 'valueUpdatedAt';
    end;
  end if;
  return result;
end;
$$;

revoke all on function public.clamp_workspace_stamps(jsonb)
  from public, anon, authenticated;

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

-- Backwards compatibility: pre-versioning clients call the
-- 4-argument form (version 1 by definition). It delegates to the
-- definer function above, so old clients get the same MFA gate,
-- clamping and downgrade refusal.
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

revoke all on function public.push_workspace_section(text, jsonb, bigint, text)
  from public, anon;
grant execute on function public.push_workspace_section(text, jsonb, bigint, text)
  to authenticated;

-- RPC-only writes: close the direct-update CAS bypass. Select (pull,
-- realtime, export) stays under own-row RLS + restrictive MFA policy.
revoke insert, update, delete on table public.workspace_sections
  from public, anon, authenticated;
grant select on table public.workspace_sections to authenticated;

drop policy if exists "users insert own workspace sections"
  on public.workspace_sections;
drop policy if exists "users update own workspace sections"
  on public.workspace_sections;
drop policy if exists "users delete own workspace sections"
  on public.workspace_sections;

notify pgrst, 'reload schema';
