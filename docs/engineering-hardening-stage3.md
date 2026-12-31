# Colosseum Engineering Hardening — Stage 3: API Reliability

Date: 30 December 2026. Base: main `7770a71` (PR #58, Stage 2).
Branch: `colosseum-hardening-stage3-api`. Preview only; merge on
Archilles' tap. **No migration and no new environment variables in
this stage** — nothing to run before merge.

Fixes Stage 1 findings P1-4 (body limits trusted Content-Length),
P1-6 in part (extraction concurrency bound; aggregate extraction
budgets remain Stage 6), P2-7 (deletion partial failure), and
P2-10 in part (deadline budgeting with AbortSignal; idempotency
partial guard, durable keys deferred with reasons below).

## 1. Streaming actual-byte body reader (all API routes)

`src/lib/api-reliability.ts` — `readBodyBytes` counts actual bytes
from the request stream and cancels the reader the moment the cap
is crossed (the crossing chunk is discarded, never retained).
Content-Length is only a fast-path rejection when it honestly
declares more than the cap; chunked, absent, malformed or lying
lengths cannot bypass the count. A body at exactly the cap passes.
JSON is parsed from the bounded buffer; multipart is counted as a
whole envelope (file included) and parsed from the bounded buffer,
so the platform parser never sees an unbounded stream. Oversized
returns 413 `{ error, code: "request_too_large", maxBytes }` with
the route's existing student-readable message.

| Route | Cap | Justification |
|---|---|---|
| `POST /api/agent` | 2 MiB | Goal 3k chars + snapshot (160k markdown chars, ~6x worst-case JSON escaping) + decks/tasks metadata. Raised from 640 KiB, which a legitimate non-ASCII snapshot could exceed. |
| `POST/DELETE /api/academic-records` | 512 KiB | 500 records × ~400 chars of schema fields. |
| `POST /api/document-markdown` | 8 KiB | One `storagePath` (≤512 chars), nothing else. The ≤50 MiB document is downloaded from private storage, never sent in the body. |
| `POST /api/academic-extract` (transcript) | 15 MiB + 32 KiB | One transcript file ≤15 MiB + multipart boundaries/fields. |
| `DELETE /api/account` | 4 KiB | One typed confirmation email. |
| `POST /api/assistant` | 768 KiB | 12 messages; model turns return in full (schema admits 30k chars each before truncation). Raised from 64 KiB, which long council answers could exceed and poison follow-ups. |
| `POST /api/assistant/photo` | 3,500,000 + 64 KiB | Base64 image ≤3.5M chars (~2.6 MiB decoded; client compresses ≤1600px JPEG) + question/history. Unchanged. |
| `POST /api/study-set` | 1 MiB | Canonical markdown ≤150,000 chars at worst-case JSON escaping + fields. Raised from ~166 KiB, which non-ASCII markdown could exceed. Document itself by storage path. |
| `POST /api/textbook` | 1 MiB | Same as study-set. |
| `GET /api/ai-credits`, `GET/HEAD /api/ping`, GET academic-records/account | no body read | Nothing is buffered, so no cap applies (`API_BODY_CAPS.noBody` records the contract). |

A source-pin test asserts every body-reading route uses the bounded
reader with its cap and that no route calls
`request.json()/formData()` or reads `content-length`.

## 2. Timeouts, cancellation, charge-on-abort

One `RouteDeadline` per invocation combines the client disconnect
signal (`request.signal`) with a route budget. The combined signal
is passed to provider calls — Gemini `abortSignal` (generateContent,
interactions `signal`, file upload/get), Groq fetch signal, council
members/judges, Eddy's harness + model — and fallback chains
(`withModelFallback`, council judges, Groq fallback) never start a
new attempt after abort. Poll loops sleep abortably. Cleanup that
must still run (credit refunds, Gemini remote-file deletion)
deliberately does not use the deadline signal.

Budgets: agent 70s, assistant 90s, photo 115s, transcript 100s,
study-set/textbook 175s, document-markdown 60s, account deletion
120s, academic-records 30s. `maxDuration` raised to match where it
was lower (assistant 90, photo 120, transcript 120, study/textbook
180, account 120). Per-attempt provider timeouts are capped by the
remaining budget, so fallback chains cannot exceed the route budget
the way two sequential 45s/120s attempts could before.

Honest errors: budget expiry → 504 `route_timeout`; client abort →
499 `client_aborted`; both carry a route-specific charge note.

Charge rules on abort-before-delivery (existing pricing otherwise
unchanged — provider-limit failures still disclose the credit that
stands):

- Eddy: base charge refunded (as before on failure).
- Assistant single / study-set / transcript: now charged as a
  1-credit reservation (`consume_ai_request_units`, migration 0021)
  so abort/timeout before delivery refunds; pre-0021 staged
  fallback has no reservation and the message says the credit was
  used. Provider failures keep existing pricing.
- Council: abort refunds in full; photo council refunds down to
  the 1-credit gate because the markdown was delivered.
- Photo vision abort: full refund. Answer-stage abort: gate stands
  (markdown delivered), disclosed.
- Textbook abort: refund in full (nothing delivered); ordinary
  generation failure still refunds down to the 1-credit gate.
- Aborted before charging (body read, queue, validation): no charge.

Not cancellable, stated plainly: synchronous PDF/Office extraction
cannot be interrupted mid-parse (deadline honoured before/after;
Stage 6 worker), and Supabase storage download has no abort option
in the SDK (bounded by the extraction gate and checked after).

## 3. Document extraction concurrency bounds

`ExtractionGate` (process-wide): 2 concurrent extractions (each can
hold a 50 MiB document → ~100 MiB document memory plus working set
on the free-tier instance), queue of 8 with a 15s wait deadline,
per-user max 2 in flight. Queue-full/queue-timeout → 503
`extraction_busy` + `Retry-After`; per-user limit → 429
`extraction_user_limit`. No credits are charged on either refusal
(the gate is acquired before charging).

Applied to the free `/api/document-markdown` route (before the
50 MiB download) and to the download+extraction phase of
study-set/textbook (released before provider generation). The free
route additionally throttles one student to 60 extraction starts
per hour — 5× the 12 document credits/hour generation quota, so
honest batch conversion is never throttled while scripted hammering
of the free route is. Generation routes do not count against that
window (already credit-bounded; batch convert+generate must not
double-count).

Single-instance limit: the gate is in process memory. It bounds the
current one-instance Render deployment; a second instance would
each admit 2. Aggregate extraction budgets (actual inflated size,
XLSX grid caps, worker) remain Stage 6.

## 4. Account deletion partial failure

Stage 2 preflight ordering is unchanged. The storage→verify→RPC
sequence is now an injected-dependency orchestrator
(`runAccountDeletion` in `src/lib/account-data.ts`) with tested
retry semantics: listing failure removes nothing; partial removal
keeps the account and a retry re-targets only what the re-list
still shows; unverifiable removal keeps the account; DB failure
after files are gone retries straight to the RPC; a lost success
response retries into the RPC's idempotent `already_deleted`.
Failure responses carry `retryable: true` plus removed/remaining
counts. Deadline abort during removal stops further batches and
reports the same retry-safe state.

## 5. Idempotency: partial guard, no migration

Durable idempotency keys were assessed and deferred: binding a key
to the credit charge needs a migration (0028, renumbered from 0027
when Stage 4 sync safety took that number: an
`api_idempotency_keys` table or a key column on
`ai_credit_reservations`, MFA-gated claim/complete RPCs, expiry,
and a decision on storing generation responses, which may contain
document markdown). Doing that safely inside this stage would
touch every charging RPC; it deserves its own reviewed migration.

What ships instead, labelled honestly: clients send an
`Idempotency-Key` per attempt on charged routes, and an in-memory
guard (`IdempotencyGuard`, 10-minute window, keyed by route + user
+ key) refuses a same-instance duplicate — in flight or completed
— with 409 `duplicate_request` before any second charge. A claim
that fails before delivery is released so an honest retry can run;
response bodies are never cached. Limits: a restart, a second
instance, a retry after the window, or a client minting a fresh
key per attempt (current UI behaviour; loading states guard
double-clicks) can still double-charge. The guard protects retries
that reuse the key, which is the contract a future durable
implementation will keep.

## Verification

Regression tests: chunked oversized, lying Content-Length both
ways, malformed length, exact cap boundary, multipart envelope cap,
abort during body read, deadline timeout-vs-client-abort,
abortable sleep, extraction gate concurrency/queue/timeout/per-user
throttle, idempotency guard states, council abort refunds
(full and photo gate), Groq signal propagation, deletion
partial-failure retry matrix, route source pins.

Local gates and CI state are reported on the PR; CI green is only
claimed from check runs on the PR head.

## Remaining stages

- Stage 4: sync safety (corrupt-workspace quarantine, tombstone
  collapse guard, stamp clamping/GC).
- Stage 5: Eddy exact/bound approvals, council topic overlap,
  memory framing, `recordOutcome`.
- Stage 6: document aggregate budgets, actual-size verification,
  extraction worker, markdown/warning caps.
- Stage 7: frontend/ops (modal focus traps, client fetch timeouts,
  render health check/env, CI hardening, request ids).
- Durable idempotency keys (migration 0028; 0027 went to Stage 4
  sync safety) as its own change.
