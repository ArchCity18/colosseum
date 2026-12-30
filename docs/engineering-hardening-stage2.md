# Colosseum Engineering Hardening — Stage 2: Database Security

Date: 30 December 2026. Base: main `a0f4ab6` (PR #57, Stage 1 audit).
Branch: `colosseum-hardening-stage2-security`. Preview only; merge on
Archilles' tap after the SQL order below.

## Findings fixed

- **P0** `delete_own_account()` referenced tables dropped in 0023 and
  failed at runtime after storage files were removed. Migration 0026
  recreates it against live tables only. Reproduced before the fix on
  a WASM Postgres replay (`relation "public.courses" does not exist`
  at 0025), fixed and smoke-tested after.
- **P1** MFA aal1 bypass through SECURITY DEFINER RPCs. `mfa_satisfied()`
  now gates create/invite/join/revoke/role/leave/remove/unban/
  ensure-own, `admin_dashboard_stats`, `refund_ai_request_units`,
  `list_own_storage_objects`, `account_deletion_preflight` and
  `delete_own_account`; the RLS helpers no longer leak membership or
  role to an aal1 session. All recreated functions pin
  `search_path = ''` with fully qualified names (invite hashing moved
  to `pg_catalog.sha256`, byte-identical hashes, no pgcrypto schema
  assumption).
- **P1** Implicit grants. 0026 revokes all table privileges from
  public/anon/authenticated on every live public table and grants back
  only what `src/` uses (matrix in the migration, section 9), revokes
  function execution to authenticated-only RPCs, and revokes default
  privileges so future objects start closed.
- **P2 (in Stage 2 scope)** last-admin trigger now fires on INSERT
  (first admin must be the creator); removed members are banned from
  rejoining (`group_bans` + `unban_group_member`, no UI yet);
  `created_at`/`joined_at` are server-forced; the sole platform owner
  cannot delete their account.
- **Deletion ordering**: `/api/account` now runs
  `account_deletion_preflight()` before removing anything, lists
  fail-closed (sole-group listing errors no longer swallowed), removes
  every batch, verifies by re-listing, and only then calls the
  deletion RPC. Partial storage failure is reported with
  removed/remaining counts and is retry-safe; pre-0026 code refuses
  deletion honestly instead of removing files first.
- **Replay harness**: `supabase/config.toml`, `scripts/db-replay.sh`,
  `supabase/tests/stage2_security_smoke.sql` (calls the RPCs for real:
  group lifecycle, ban/rejoin, grant matrix, last-admin INSERT, MFA
  aal1 denials + aal2 success, deletion transfer + idempotent retry,
  sole-owner refusal), and a `DB replay` GitHub workflow handed over at `docs/ci/db-replay.yml` (the GitHub integration cannot write `.github/workflows/` files — 403 confirmed — so Archilles copies it verbatim to `.github/workflows/db-replay.yml`; until then replay does not run in CI).

## Verification status (honest)

- SQL executed on WASM Postgres (PGlite) with stubbed auth/storage
  schemas: migrations 0001–0026 replay clean, 0026 idempotent on a
  second run, smoke suite passed twice (rollback-clean). This caught
  one real bug (`pg_catalog.current_date` is invalid) before review.
- **Not yet executed against a real Supabase stack or production.**
  Stubs are not GoTrue/PostgREST/the storage service. First real run:
  `bash scripts/db-replay.sh` locally, or CI `DB replay` once the
  workflow handover file is added
  (needs Supabase CLI + Docker + psql).
- Static pins in `src/lib/hardening-sql.test.ts` include a scan that
  no live function body references a 0023-dropped table, MFA-before-
  mutation ordering per RPC, and the grant matrix.

## Exact run order before merge

1. In the Supabase SQL editor, capture live grants (read-only) and
   compare with migration section 9; stop if the app relies on a
   grant 0026 does not restore:
   `select table_name, grantee, string_agg(privilege_type, ', ' order by privilege_type) from information_schema.role_table_grants where table_schema = 'public' and grantee in ('anon','authenticated','public') group by table_name, grantee order by 1, 2;`
2. Run the whole of `supabase/migrations/0026_stage2_security_hardening.sql`
   once in the SQL editor (idempotent if re-run). Confirm no error.
3. Smoke in the app: sign in, open a group, send a message, check
   credits indicator, export account data. If MFA-enrolled, confirm
   the aal2 session still works.
4. Then merge the PR (Render auto-deploys). Merging before step 2
   only disables account deletion with an honest message; applying
   SQL first is still the required order.

## Remaining risks / not in this stage

- Grant reset could break an app path static analysis missed; that
  fails closed with permission errors and is fixed by one explicit
  grant in a follow-up migration.
- `workspace_sections` direct update remains granted (sync RPC is
  security-invoker); CAS bypass by the owner of their own rows is a
  data-integrity residual, not cross-user. Stage 4 sync work owns it.
- No unban UI yet; admin recourse is the RPC or deleting the
  `group_bans` row in the dashboard.
- Stages 3–7 from the Stage 1 audit (streaming body limits, sync
  quarantine, Eddy approvals, document budgets, frontend/ops) are
  untouched.
