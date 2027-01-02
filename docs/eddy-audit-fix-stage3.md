# Eddy audit fix Stage 3 — approval integrity

Preview only until Archilles merges. Fixes audit P1 3/4 and the
audit-content P2. **Manual order: apply migration 0030, run its
smoke, then merge.** No env vars.

## What changed

- **Provenance bound (hash v2).** `computeApprovalHash` now binds
  `provenance` alongside params/cost/owner/expiry/id, so stripping
  the "proposed after reading your materials" warning invalidates
  the approval. No v1 acceptance path: proposals issued before
  deploy (15-minute TTL) fail verification and Eddy is asked
  again. The hash stays deliberately **unkeyed** — there is no
  server secret a browser could verify with, and a shipped
  "secret" would be public theatre. The hash is tamper-evidence
  between issue and execution (attacker = model/document-steered
  content, not the owner, who can create tasks/spend directly);
  single-use is enforced server-side where no secret is needed.
- **Server-side consumption for local approvals.** Spend
  proposals already claim durably in their downstream route via
  the approval-derived idempotency key. Local proposals
  (create-tasks, memory) now claim scope `eddy-approval` in
  `api_idempotency_keys` via authenticated
  `POST /api/agent/approval` (origin + session + MFA-bearer
  checks, 4 KiB body cap, key derived server-side from the hash,
  owner/expiry validated) **before** executing, write the local
  change + approved audit entry in one workspace write, then
  settle completed (24-hour retention). Definite no-effect
  failure (storage full) settles failed and releases the same
  card for retry; consent-off memory is refused before claiming
  so it never burns an approval. A second tab/device gets
  `duplicate_in_flight`/`duplicate_completed` and executes
  nothing. The capped audit log is now only a fast-path record —
  eviction, sync overwrite or another device cannot replay.
  Approving needs a connection (the Approve button disables
  offline with honest copy; Decline still works offline). A lost
  settle-completed is safe: the 15-minute claim lease outlives
  the proposal's remaining TTL, and the local audit entry stands.
- **Migration 0030** (`0030_eddy_approval_scope.sql`, idempotent):
  adds `eddy-approval` to the scope constraint and both RPC
  allowlists; function bodies are otherwise byte-identical to
  0029 (generated from it, pinned by test). No new table/columns/
  grants. Only a hash, kind outcome (`approved`/`released`) and
  timestamps reach Postgres — never task/topic/correction text.
- **Fail-closed pre-migration degradation.** If 0030 is not
  applied, the claim route refuses 503
  `approval_claim_unavailable` (unknown scope, or non-durable
  in-memory fallback pre-0029) and the panel executes nothing,
  with retryable copy. No silent local-ledger fallback. Spend
  approvals keep working. Applying 0030 before merging means
  production never sees this state.
- **Audit content minimisation.** Proposed/approved/declined/
  claim-failed entries store kind + provenance + counts + hash
  only (`proposalAuditDetail`); unknown tool names (model text)
  store as `unknown-tool`; don't-know gaps store count/date only
  (`unanswered-question`), never goal text. Stored entries from
  before minimisation are allowlist-sanitised on workspace/memory
  read (`minimiseAuditDetail`, gap topic replacement), so old
  label/goal text clears from display, storage and sync on the
  next write. Privacy, Help and panel copy now say exactly this,
  including the server hash check and its 24-hour retention.

## Manual steps (Archilles, in order)

1. In Supabase SQL editor, run
   `supabase/migrations/0030_eddy_approval_scope.sql` (after
   0029, which is already applied). Safe to re-run.
2. Run `supabase/tests/eddy_approval_smoke.sql` the same way —
   it rolls back and leaves no data; any failure raises.
   (Local alternative: `scripts/db-replay.sh`, now including
   this smoke.)
3. Merge this PR, then live-check: approve a create-tasks card
   (tasks appear once), approve the same card in a second tab
   before the first settles if you can (refused as already being
   used), and check the audit log shows
   `create-tasks provenance=… tasks=N` with no label text.

## Remaining

Audit stages 4 (brain quality) and 5 (live evals/metrics).
Kill switch still does not revoke already-issued spend
proposals (audit P2, not Stage 3 scope). Live cross-device
replay proof is step 3 above; CI proves the claim semantics
against a fake RPC and the SQL shape, not production Postgres.
