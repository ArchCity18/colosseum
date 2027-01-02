# Red-team Stage C — mandatory payload-bound idempotency / money correctness

Findings 5 (idempotency optional and incomplete) and 9 (direct
credit/idempotency RPC hammering) from
`colosseum-redteam-swarm-2027-01-02.md`. Preview only; do not merge
until the manual SQL order below is done.

## What changed

- **Mandatory key.** Every spend route (agent, assistant,
  assistant-photo, study-set, textbook, academic-extract) checks
  `Idempotency-Key` before body parsing or any work: missing →
  400 `missing_idempotency_key`, malformed → 400
  `invalid_idempotency_key`, nothing charged. Eddy local-approval
  claims keep their server-derived key. Free paths that never
  charge (agent settings intent, local transcript parse) still
  require a valid key header but do not claim one.
- **Payload-bound.** The claim binds SHA-256 of the canonical
  cost-relevant payload (scope, action/options, document path,
  markdown/photo/file content hash, programme, council/mode,
  approval hash). Raw payloads, document content and secrets never
  reach the database — only key hash + payload hash. Same key +
  different payload → 409 `idempotency_payload_conflict` before
  charging, in-flight and after completion. Pre-0031 rows without
  a payload hash conflict rather than guess.
- **Stable client keys.** `src/lib/idempotency-client.ts`:
  one key per logical operation, reused across double-clicks and
  lost-response retries (fetch threw), retired once any HTTP
  response is received so the next attempt is a new operation.
  Eddy approval spend keeps its deterministic approval key.
- **Money-accurate settling.** Outcomes are `delivered`,
  `partial_charge_stands`, `failed_charge_stands` and `released`,
  recorded with net credits charged. Only `released` (nothing
  charged net: pre-charge failure or confirmed full refund) frees
  the key. Gate/partial charges, unconfirmed refunds and provider
  failures keep the key terminal for 24 hours. Every terminal
  path settles, including study-set PDF success (previously
  unsettled), PDF parse/schema failures, council gate failures,
  and abort paths (settled after the refund decision, not before).
  Council reservations are now bound to the claim.
- **No downgrade fallbacks.** The in-memory idempotency guard and
  the staged single-credit charge fallback are deleted. Missing
  claim/charge RPC (migration drift) → 503 before charging.
  `consume_ai_request` loses its authenticated grant in 0031.
- **RPC hammering bound (0031).** Per-user fixed-window rate
  buckets checked inside claim (90/min), settle (180/min),
  consume (90/min), refund (90/min) and peek (600/min) before
  locks/GC/row work; the bucket table and internal function are
  RPC-only with no grants. GC is bounded (own rows ≤100/claim,
  global sweep try-locked ≤50, credit cleanup ≤100/consume), so
  no scheduled GC job is required. Rate-limited consume returns
  `rate_limited: true`, mapped to 503 (not a credit-limit claim);
  rate-limited refund returns 0, so the charge stands and the key
  stays terminal — never a silent release.

## Manual order (Archilles) — SQL BEFORE merge, same sitting

1. Supabase SQL editor: run
   `supabase/migrations/0031_payload_bound_idempotency.sql` once,
   after 0030. Idempotent; confirm no error.
   - Between SQL and merge deploy, the old client fails closed:
     its two-argument claim hits the refusing stub (spend routes
     503, no charge) and its settle signature is gone (claims
     lease-block replay for 15 minutes). Keep the window short.
   - Merging before SQL is also fail-closed (new client 503s on
     the missing three-argument claim), but SQL-first is the
     intended order so spend routes never sit down longer than
     the deploy.
2. Smoke (signed in, after merge deploy): ask the assistant one
   question; generate one study set; double-tap a generation
   button (second attempt refuses, one charge); approve one Eddy
   local proposal. All should behave exactly as before.
3. Merge tap, then verify live version on `/api/ping`.

## Evidence

- PGlite (WASM Postgres) replay of migrations 0001–0031 with
  stubbed auth/storage (pgcrypto/vector neutralised): clean;
  0031 re-run idempotent; stage2 + stage4 + stage7 + idempotency
  (incl. payload conflict, partial-charge terminal, unbound-claim
  refusal, claim/consume rate limits) + eddy-approval smoke
  suites pass. Not executed against real Supabase.
- Adversarial unit tests in `src/lib/durable-idempotency.test.ts`
  (missing/malformed key, payload swap, concurrent duplicate,
  lost response, partial/refund settle, missing-RPC 503, client
  key reuse/retire) plus route/client source pins.
- Full gates recorded in the PR.

## Remaining / honest limits

- Completed replays return 409 + original status/code, not the
  original body, by design. A lost successful response cannot be
  replayed; the retry is refused duplicate (no second charge) and
  regenerating means a conscious new request.
- A hard crash after charging but before settle leaves the key
  claimed until the 15-minute lease expires; same-key retries
  refuse in-flight until then. No double charge either way.
- Rate limits are fixed one-minute windows per user; they bound
  own-account RPC abuse, they are not a global provider budget
  (Stage A/F territory).
- Agent payload includes the workspace snapshot: a lost-response
  retry after the workspace changed conflicts 409 (no charge)
  instead of replaying; the next attempt mints a fresh key.
