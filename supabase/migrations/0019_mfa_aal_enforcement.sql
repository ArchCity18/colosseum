-- Database-level MFA (AAL2) enforcement.
--
-- Problem: enrolling a TOTP factor only helps if every data path
-- demands a session that actually completed the challenge. Until now
-- a password-only (aal1) session for an MFA-enrolled account could
-- still read/write every table its RLS policies allowed; the app's
-- /mfa challenge page was a UI gate, not a data gate.
--
-- Fix: one RESTRICTIVE policy per RLS-enabled public table (plus
-- storage.objects). Restrictive policies AND with the existing
-- permissive policies, so this migration only ever narrows access:
--   * no verified factor            -> mfa_satisfied() is true, no change
--   * verified factor + aal2 JWT    -> true, no change
--   * verified factor + aal1 JWT    -> false, every row hidden/blocked
--     until the session completes the MFA challenge (which reissues
--     the JWT with aal=aal2).
--
-- Who is NOT affected:
--   * anon / public: the policies are TO authenticated only, and no
--     permissive policy in this schema grants anon anything anyway.
--   * service_role: bypasses RLS entirely (BYPASSRLS), as before.
--     Trusted server jobs and the dashboard keep working; that is
--     also the recovery path below.
--   * SECURITY DEFINER functions owned by postgres (create_study_group,
--     join_study_group, admin_dashboard_stats, consume_ai_request,
--     ...): definer functions bypass RLS on the tables they touch, so
--     this migration does NOT gate those RPCs. That is a known
--     residual: an aal1 session for an enrolled account could still
--     call them. Closing it means adding an explicit
--     public.mfa_satisfied() check inside each definer function;
--     migration 0021 does that for the AI-credit functions it
--     (re)creates, the group/admin functions still need the same
--     treatment in a follow-up that recreates their current bodies.
--   * SECURITY INVOKER functions (push_workspace_section,
--     save_academic_records) run under the caller's RLS, so they are
--     gated by these policies with no extra work.
--   * Realtime: payloads are filtered by RLS, so an aal1 enrolled
--     session receives no row changes until it steps up to aal2.
--
-- Lockout analysis (read before applying):
--   * Only users WITH a verified factor can be locked out, and only
--     until they complete the challenge. Users without MFA see no
--     change at all; there is no forced enrollment here.
--   * Sequencing: apply this only once the deployed app routes aal1
--     enrolled sessions to the MFA challenge (the /mfa page). If it
--     is applied before that routing ships, enrolled users will see
--     empty data / permission errors with no in-app way to step up.
--   * Lost authenticator recovery (operator, not the user): remove
--     the factor in the Supabase dashboard (Authentication -> Users
--     -> user -> MFA factors), via the Auth admin API with the
--     service-role key, or in SQL as postgres:
--       delete from auth.mfa_factors where user_id = '<uuid>';
--     The account then has no verified factor, mfa_satisfied() is
--     true at aal1 again, and the user can re-enroll. Verify identity
--     out-of-band before doing this for anyone.
--   * Unverified (abandoned enrollment) factors do not trigger the
--     gate: only status = 'verified' counts.
--
-- Future tables: the loop below covers every public table that has
-- RLS enabled at apply time, and storage.objects. A table created
-- later does NOT inherit the policy automatically; whoever adds a
-- table must add the same restrictive policy (0021 does this for
-- ai_credit_reservations). Re-running this migration is safe and
-- will pick up any table added since.

-- True when this session may touch data: either it stepped up to
-- aal2, or the account has no verified factor to step up with.
-- SECURITY DEFINER because authenticated cannot read auth.mfa_factors;
-- the function takes no arguments and only ever inspects the
-- caller's own uid/JWT, so there is nothing to abuse by calling it.
create or replace function public.mfa_satisfied()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select auth.jwt() ->> 'aal') = 'aal2', false)
      or not exists (
        select 1
        from auth.mfa_factors f
        where f.user_id = (select auth.uid())
          and f.status = 'verified'
      )
$$;

revoke all on function public.mfa_satisfied() from public, anon;
grant execute on function public.mfa_satisfied() to authenticated;

-- Apply (idempotently) to every RLS-enabled table in public, plus
-- storage.objects. The (select ...) wrapper lets Postgres evaluate
-- the function once per statement (initplan) instead of per row.
do $$
declare
  target record;
begin
  for target in
    select n.nspname as schema_name, c.relname as table_name
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r'
      and c.relrowsecurity
      and (
        n.nspname = 'public'
        or (n.nspname = 'storage' and c.relname = 'objects')
      )
  loop
    execute pg_catalog.format(
      'drop policy if exists %I on %I.%I',
      'mfa aal2 required when enrolled', target.schema_name, target.table_name
    );
    execute pg_catalog.format(
      'create policy %I on %I.%I as restrictive for all to authenticated '
      || 'using ((select public.mfa_satisfied())) '
      || 'with check ((select public.mfa_satisfied()))',
      'mfa aal2 required when enrolled', target.schema_name, target.table_name
    );
  end loop;
end;
$$;
