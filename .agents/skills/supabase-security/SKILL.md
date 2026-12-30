---
name: supabase-security
description: Supabase Auth, MFA, RLS, SECURITY DEFINER RPCs, storage and multi-user isolation for Colosseum. Use for any migration, policy, grant, group RPC or storage change.
---

# Supabase Security — Colosseum

## Ground truth in this repo
- Migrations live in `supabase/migrations/0001`–`0025`, applied manually by Archilles in order; merging code that needs a migration before he runs it breaks production. State SQL order before merge, always.
- `public.mfa_satisfied()` (0019) gates RLS tables + `storage.objects` via restrictive policies; only verified-factor users at aal1 are blocked. SECURITY DEFINER functions bypass RLS, so each definer RPC needs its own `mfa_satisfied()` check — credit RPCs have it (0021), group/admin RPCs are the known residual.
- Private bucket `colosseum-textbooks`, owner-folder policies, MIME allow-list PDF/PPTX/XLSX (0024). Signed URLs are one hour; never cache them.
- No service-role key in app code. API auth is cookie or bearer JWT, fail-closed: malformed bearer never falls back to cookie.

## Rules
1. Every new table: RLS enabled, own-row policies, restrictive MFA policy, grants reviewed (`revoke` from public/anon by default).
2. Every SECURITY DEFINER function: `set search_path = ''`, schema-qualify everything, check `auth.uid()` is not null, check `mfa_satisfied()`, authorise the specific row (owner/admin/member) inside the function — never trust a client-supplied user id.
3. Membership lookups filter by the signed-in user before expecting one row; RLS may return the whole member list.
4. Invites are hashed, revocable, expiring; join paths rate-limited; zero-admin and last-admin races guarded in the database, not the UI.
5. Storage: owner-folder prefix check on every path, quota triggers (300 objects / 500 MiB), macro-enabled Office types never allowed.
6. Destructive migrations refuse when rows exist, never silent CASCADE (see 0023 pattern).
7. A migration unexecuted against a real database is labelled unexecuted, however green local tests are. Prefer a disposable-database run first.
8. Lockout recovery must be documented before enforcing anything that can lock Archilles out (dashboard factor removal for MFA).

## Verify
- `src/lib/hardening-sql.test.ts` pins migration invariants — extend it with every security migration.
- Test matrix: owner, other member, non-member, anon, aal1-with-factor, aal2, missing creator row.
- Direct RPC calls (not just UI paths) must fail closed.
