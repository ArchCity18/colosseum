-- Prevent API roles from creating objects in schemas used by privileged RPCs.
-- Existing app queries use Supabase's parameterized query builder; this also
-- prevents object-shadowing attacks against SECURITY DEFINER group functions.

revoke create on schema public from public, anon, authenticated;
revoke create on schema extensions from public, anon, authenticated;
revoke create on schema auth from public, anon, authenticated;

-- Keep trusted schemas ahead of the temporary schema for privileged functions.
-- pg_catalog is explicit and first so built-in functions cannot be shadowed.
alter function public.create_study_group(text, text, text)
  set search_path = pg_catalog, auth, public, extensions, pg_temp;
alter function public.create_group_invite(uuid)
  set search_path = pg_catalog, auth, public, extensions, pg_temp;
alter function public.join_study_group(text)
  set search_path = pg_catalog, auth, public, extensions, pg_temp;
