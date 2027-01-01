# Durable API idempotency (migration 0029)

The last outstanding hardening item. Stage 3 shipped an in-memory
idempotency guard (10-minute window, one Render instance); a
restart, a second instance, or a late retry could still
double-charge. This change makes the claim durable in Postgres.

## What shipped

- `supabase/migrations/0029_durable_idempotency.sql` —
  `api_idempotency_keys`, one row per (user, scope, key_hash).
  The raw `Idempotency-Key` never reaches the database; the
  server sends SHA-256 hex. No grants, no permissive policy,
  restrictive MFA policy; only two SECURITY DEFINER RPCs touch
  the table, each checking `auth.uid()` + `mfa_satisfied()` and
  scoping every statement to the caller.
- `claim_api_idempotency(scope, key_hash)` — atomic
  insert-or-inspect under the unique constraint, per-user
  advisory lock, fencing `claim_token`:
  - `claimed` — 15-minute lease (longest route deadline 175s);
    duplicates during the lease get `duplicate_in_flight` (409).
  - `completed` — retained 24 hours; replays get
    `duplicate_completed` (409) with the original HTTP
    status/code only. Response bodies are never stored (they may
    contain document markdown).
  - `failed` — releases the key; the next claim reclaims the row
    immediately, so an honest retry after a refunded failure runs.
  - Expired claimed/completed rows are reclaimed with a fresh
    fencing token; the old token can no longer settle.
  - Abuse bound: 1000 unexpired rows per user (`rate_limited`,
    429, no charge). Expired rows are GC'd opportunistically
    inside claim (own rows + bounded global sweep).
- `settle_api_idempotency(...)` — token-fenced, outcome
  completed/failed, binds the outcome to the credit reservation
  that paid (verified to belong to the caller; foreign ids are
  dropped). Same token + same outcome re-settle is a no-op
  success (lost settle response); stale token or outcome flip
  is refused.
- `src/lib/durable-idempotency.ts` — hashing, strict RPC shape
  parsing, refusal mapping (409/400/429/403/503), settle with
  one retry. All six spend routes claim before charging and
  await settle before replying: agent, assistant,
  assistant-photo, study-set, textbook, academic-extract.
  Eddy approvals already send a deterministic key derived from
  the approval hash, so a double-tapped approval replays into
  the same durable row.
- Malformed keys are now refused 400 (previously treated as no
  key); missing keys still run unprotected, as before — every
  first-party client sends a UUID or approval-derived key.

## Pre-migration degradation (honest)

If the RPC does not exist yet, claim falls back to the Stage 3
in-memory guard — same-instance protection only, labelled
`durable: false` in code. Any other RPC error refuses the
request before charging (503): when we cannot prove a request
is not a duplicate, we do not take credits for it. MFA failure
is 403. Merging before applying 0029 therefore does not break
spend routes; it leaves the cross-instance window open until
the SQL runs. Preferred order is still SQL first.

## Manual steps (Archilles, before merge)

1. Supabase SQL editor: run
   `supabase/migrations/0029_durable_idempotency.sql` once,
   after 0028. Idempotent; confirm no error.
2. Smoke: sign in, ask the assistant one question (charge
   lands), generate one study set; both should succeed exactly
   as before. Optional double-submit check: double-tap a
   generation button — second attempt should refuse, one charge.
3. Merge tap. Verify live version on `/api/ping`.

## Evidence

- PGlite (WASM Postgres) replay of migrations 0001–0029 with
  stubbed auth/storage (pgcrypto/vector neutralised): clean;
  0029 re-run idempotent; stage2 + stage4 + stage7 +
  idempotency smoke suites all pass (claim/duplicate/settle/
  fencing/expiry reclaim/cross-user isolation/foreign
  reservation dropped/direct-table denial/MFA aal1 denial +
  aal2 success). Not executed against real Supabase.
- Unit/adversarial tests in `src/lib/durable-idempotency.test.ts`
  plus route source pins (claim before charge, awaited settle,
  reservation binding, Eddy approval key).
- Full gates recorded in the PR.

## Remaining / honest limits

- A request that dies after charging but before settle leaves
  the key `claimed` until the 15-minute lease expires; retries
  with the same key refuse as in-flight until then (new key =
  new attempt, as today). Refund paths settle `failed`, so this
  needs a hard crash mid-route.
- Completed replays return 409 + original status/code, not the
  original body, by design. Clients that lose a response must
  send a new request (and pay again) to regenerate content —
  the same contract as Stage 3, now durable.
- Council charging inside the assistant route binds the primary
  reservation only where the route itself charges; the claim
  still prevents a duplicate council charge on replay.
