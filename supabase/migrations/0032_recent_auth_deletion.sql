-- Stage D: direct-RPC deletion must meet the same gates as /api/account.
-- Old delete_own_account() becomes internal-only; the public wrapper
-- requires MFA, recent auth (JWT amr / last_sign_in_at, 30 min),
-- typed-email confirmation, and zero remaining own/sole-group storage.
create or replace function public.recent_auth_satisfied()
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare v_user uuid := (select auth.uid()); v_latest timestamptz;
begin
  if v_user is null then return false; end if;
  select pg_catalog.max(pg_catalog.to_timestamp((e ->> 'timestamp')::double precision))
    into v_latest
    from pg_catalog.jsonb_array_elements(
      case when pg_catalog.jsonb_typeof((select auth.jwt()) -> 'amr') = 'array'
           then (select auth.jwt()) -> 'amr' else '[]'::jsonb end) e
   where (e ->> 'timestamp') ~ '^[0-9]+(\.[0-9]+)?$';
  select pg_catalog.greatest(v_latest, u.last_sign_in_at) into v_latest
    from auth.users u where u.id = v_user;
  return v_latest is not null
     and v_latest >= pg_catalog.now() - interval '30 minutes'
     and v_latest <= pg_catalog.now() + interval '5 minutes';
end $$;
revoke all on function public.recent_auth_satisfied() from public, anon, authenticated;

create or replace function public.delete_own_account_confirmed(p_confirmation text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_user uuid := (select auth.uid()); v_email text;
begin
  if v_user is null then raise exception 'Authentication required' using errcode='42501'; end if;
  if not public.mfa_satisfied() then raise exception 'MFA verification required' using errcode='42501'; end if;
  if not public.recent_auth_satisfied() then
    raise exception 'Recent authentication required' using errcode='42501'; end if;
  select u.email into v_email from auth.users u where u.id = v_user;
  if v_email is not null and pg_catalog.lower(pg_catalog.btrim(coalesce(p_confirmation,''))) <> pg_catalog.lower(v_email) then
    raise exception 'Deletion confirmation mismatch' using errcode='P0001'; end if;
  if v_email is null and pg_catalog.upper(pg_catalog.btrim(coalesce(p_confirmation,''))) <> 'DELETE MY ACCOUNT' then
    raise exception 'Deletion confirmation mismatch' using errcode='P0001'; end if;
  -- No orphaned files: own folders, plus whole folders of sole-member
  -- groups the caller created (deleted with the account).
  if exists (
    select 1 from storage.objects o where
      (o.bucket_id='colosseum-textbooks' and (storage.foldername(o.name))[1]=v_user::text)
      or (o.bucket_id='colosseum-resources' and (storage.foldername(o.name))[2]=v_user::text)
      or (o.bucket_id='colosseum-resources' and (storage.foldername(o.name))[1] in (
        select sg.id::text from public.study_groups sg
        where sg.created_by=v_user and not exists (
          select 1 from public.group_members gm
          where gm.group_id=sg.id and gm.user_id<>v_user)))
  ) then raise exception 'Storage cleanup required before account deletion' using errcode='P0001'; end if;
  return public.delete_own_account();
end $$;
revoke all on function public.delete_own_account_confirmed(text) from public, anon;
grant execute on function public.delete_own_account_confirmed(text) to authenticated;
-- Internal only from now on (wrapper owner can still call it).
revoke all on function public.delete_own_account() from public, anon, authenticated;

-- Preflight now proves 0032 + recent auth too, before files are removed.
create or replace function public.account_deletion_preflight()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_user uuid := (select auth.uid()); v_sole boolean := false;
begin
  if v_user is null then raise exception 'Authentication required' using errcode='42501'; end if;
  if not public.mfa_satisfied() then raise exception 'MFA verification required' using errcode='42501'; end if;
  if not public.recent_auth_satisfied() then
    raise exception 'Recent authentication required' using errcode='42501'; end if;
  select exists (select 1 from public.platform_admins pa where pa.user_id=v_user and pa.role='owner')
     and (select count(*) from public.platform_admins pa where pa.role='owner') <= 1 into v_sole;
  return pg_catalog.jsonb_build_object('migration','0032','ready',not v_sole,'sole_platform_owner',v_sole);
end $$;
revoke all on function public.account_deletion_preflight() from public, anon;
grant execute on function public.account_deletion_preflight() to authenticated;
comment on function public.delete_own_account_confirmed(text) is
  'Stage D deletion entry point: MFA + recent-auth (30m) + typed confirmation + storage-empty, then internal delete_own_account(). Direct old RPC revoked.';
