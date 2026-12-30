# Colosseum Engineering Hardening — Stage 1: Skills + Audit

Date: 30 December 2026. Base: main `3f1bc41` (PR #56). Branch: `colosseum-engineering-hardening`.
Stage 1 only: 10 repository skills created, comprehensive audit, **no application code modified**.
No SQL executed locally or against production; database findings are static analysis of migrations 0001–0025 plus `src/` usage.

## Executive summary

Colosseum is a hardened student product, not a prototype: RLS + database MFA, atomic credits,
approval-gated Eddy, canonical-markdown document pipeline, offline sync with CAS revisions.
The audit found **one P0 confirmed bug** (account deletion RPC broken by a later migration),
a cluster of P1s around SECURITY DEFINER MFA coverage, implicit database grants, API body
limits that trust Content-Length, and sync data-loss paths — all fixable in small staged PRs.
No rebuild needed or recommended.

## Architecture assessment

Next.js 16.5 / React 19 / TypeScript on Render (merge auto-deploys), Supabase Postgres/Auth/
Storage, Gemini (documents, Eddy, generation) + Groq/Qwen (council text only). Framework-free
domain core in `src/lib` with colocated tests (296 passing). Workspace sync is JSONB sections
with revision CAS; documents convert once to canonical markdown; credits enforced in Postgres.
Strengths: fail-closed bearer auth, origin checks, CSP/security headers, safe markdown
rendering, deterministic sync merge, schema-version downgrade refusal, honest error taxonomy
(account vs provider limits), kill switch for Eddy.

## Skills created (.agents/skills/)

No existing skills found in repo (no `.agents/`, `.codex/`, or `skills/`). Created, each with
YAML frontmatter (name + description) and Colosseum-specific conventions:
supabase-security, nextjs-engineering, application-security, database-engineering,
ai-agent-engineering, offline-sync-engineering, document-processing-security,
qa-testing-engineering, frontend-accessibility, devops-production-readiness.
Structure validated: frontmatter parses, name matches directory, descriptions substantive.

## Confirmed findings

### P0
1. **`delete_own_account()` broken by migration 0023.** 0020 references tables
   (`courses`, `resources`, `flashcard_decks`, `quizzes`, `documents`) dropped in 0023;
   PL/pgSQL bodies are not validated at creation, so the RPC fails at runtime — after
   `/api/account` has already removed storage files. Files gone, account intact.
   Fix in 0026: recreate without dead-table statements; add a test that calls the RPC in a
   rolled-back transaction (regex tests cannot catch this class).

### P1
2. **MFA aal1 bypass via SECURITY DEFINER RPCs.** 0019 gates tables/storage; definer
   functions bypass RLS and only credit RPCs check `mfa_satisfied()`. Ungated: group RPCs
   (create/invite/join/revoke/role/leave/remove/ensure-own), `admin_dashboard_stats`,
   `delete_own_account`, `list_own_storage_objects`, `refund_ai_request_units`.
   A password-only session of an MFA-enrolled user can call these directly via PostgREST.
3. **Implicit/inconsistent database grants.** Most tables never received explicit grants;
   depending on live default privileges, either dormant policies are live direct-write
   bypasses (invite token forgery, creator reassignment, backdated `created_at` defeating
   quota triggers, direct workspace writes bypassing CAS) or intended paths silently depend
   on RPCs. Verify live grants, then explicit revoke + minimum grant-back + default-privileges
   revoke in 0026.
4. **Every API body limit relies solely on Content-Length.** Chunked/absent/malformed length
   bypasses, then `request.json()`/`formData()` buffers unbounded (agent, academic-records,
   document-markdown, academic-extract, account, assistant, photo, study-set, textbook).
   Authenticated memory DoS on one free-tier instance. Fix: shared streaming
   `readBodyWithLimit`, Content-Length as fast-path only.
5. **Corrupt local workspace can tombstone the account copy everywhere.** Parse failure
   returns empty workspace; sync stamps tombstones for every missing snapshot id and pushes.
   Fix: quarantine unparseable data, sync read-only/error, never generate tombstones from a
   collapsed local state.
6. **Document extraction has no aggregate CPU/memory/time bound.** Declared zip sizes
   trusted (actual inflated size unverified), unbounded XLSX grid/markdown before caps,
   synchronous PDF inflation blocking the event loop, no concurrency limit on free
   `/api/document-markdown` or pre-charge extraction. Fix: aggregate budgets, actual-size
   verification, semaphore/worker + deadline, per-user throttling.

### P2
7. Account deletion partial failure (files removed, account kept), non-idempotent retry,
   sole-group listing errors swallowed, sole platform owner can delete themselves.
8. Cookie MFA gate fails open on AAL lookup error (`src/proxy.ts`); DB checks backstop most
   data paths.
9. Eddy approval not exact/bound: create-tasks card shows first 6 tasks only; proposals lack
   owner/expiry binding; council topic not checked against document text; memory interpolated
   into system prompt unframed; `recordOutcome` never called (mastery does not learn).
10. Timeouts abandon but do not cancel provider work; fallback chains exceed route budgets;
    charged routes have no idempotency keys (retry can double-charge).
11. Sync clock-skew permanent (future stamps win forever), tombstones never GC'd, maps
    uncapped toward the 8 MiB section ceiling.
12. `protect_last_group_admin` INSERT branch dead (trigger lacks INSERT); removed members
    can rejoin with the same invite; invite creation/group size unbounded.
13. No migration reproducibility: no `supabase/config.toml`, manual SQL-editor application,
    early migrations non-idempotent, no record of applied state. CI `db reset` replay +
    RPC smoke tests would have caught finding 1.
14. Offline document store loads all blobs to list/store/clear; PDF markdown can exceed the
    150k client schema and silently drop the documentMeta item; Office warnings can exceed
    client max the same way.

### P3 / potential / recommendations
Invite join throttling; storage policy UUID-cast hardening; quota-trigger indexing;
`admin_dashboard_stats` metadata cast guard; `push_workspace_section` schema-version ceiling;
`save_academic_records` null/length/client_id checks; export pagination (silent truncation
past PostgREST max-rows); hidden sheets/speaker notes extracted without opt-out; RAG
ASCII-only terms; modal focus traps missing on three surfaces; render.yaml health-checks
`/welcome` not `/api/ping`, env list incomplete, no startup env validation; CI actions
tag-pinned, no audit/secret scan, no route integration/e2e tests; observability lacks
request ids/latency/client errors.

## Staged implementation plan (small reviewable PRs)

- **Stage 2 (P0/P1 security):** migration 0026 — fix `delete_own_account`, MFA checks in all
  definer RPCs, explicit grants reset (after live grant verification), last-admin trigger
  INSERT, `created_at` guard triggers, group bans. Archilles runs SQL before merge; disposable
  DB replay first. Add config.toml + CI db-reset/RPC smoke tests.
- **Stage 3 (API reliability):** streaming body-limit helper across routes + tests; deletion
  idempotency/fail-closed listing; proxy MFA fail-closed; idempotency keys on charged routes;
  deadline budgeting with AbortSignal.
- **Stage 4 (sync safety):** corrupt-workspace quarantine, tombstone collapse guard, stamp
  clamping, tombstone GC, offline blob metadata store.
- **Stage 5 (Eddy):** exact/bound approvals, council topic overlap check, memory framing,
  wire `recordOutcome`.
- **Stage 6 (documents):** aggregate extraction budgets, actual-size verification, semaphore,
  throttling, markdown/warning caps aligned to client schema.
- **Stage 7 (frontend/ops):** modal focus traps, fetch timeouts, render health check/env,
  CI hardening, observability request ids.

Each stage: preview PR, screenshots where UI changes, migration order stated, merge on
Archilles' tap, live marker verified. Live-test pile (real photo/PPTX/Eddy run, phone sync,
airplane mode) remains the proof gate alongside.

## Production-readiness assessment

Exam-usable today; cohort-scale needs Stage 2–3 plus paid Gemini tier before Founding-150
peak load. Remaining vulnerabilities are the findings above — none requires rebuilding.
