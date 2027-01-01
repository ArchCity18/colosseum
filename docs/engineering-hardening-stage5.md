# Colosseum Engineering Hardening — Stage 5: Eddy AI Engineering

Date: 31 December 2026. Base: main `88a404a` (PR #60, Stage 4).
Branch: `colosseum-hardening-stage5-eddy`. Preview only; merge on
Archilles' tap. **No migration and no new environment variables in
this stage** — nothing to run before merge. Migration numbering:
**0028 stays reserved for durable API idempotency** (Stage 3); this
stage needs no 0029 (reasoning in §1).

Fixes Stage 1 finding P2-9 (Eddy approval not exact/bound,
`recordOutcome` never called, memory interpolated unframed, council
topic unchecked) and hardens the surrounding agent surface:
injection resistance, retrieval isolation, tool validation, memory
consent/export, exact usage accounting, provider failure states.

## Deterministic shell vs model decisions

The model decides wording and which tool to try. Everything that can
spend, write, disclose, or remember is decided by deterministic code
outside the model:

| Decision | Decided by |
|---|---|
| Tool exists / args valid / object owned | Strict zod schemas + snapshot ownership re-check (`agent.ts`) |
| Proposal may be created (consent, council exfiltration, memory instruction) | `toProposal` policy checks |
| What the student approved = what executes | SHA-256 approval binding + single-use ledger (`agent-approval.ts`) |
| Charge stands vs refund | `agentChargeDecision` (one function, route + copy) |
| Memory writes | Student action/outcome/approved proposal only (`agent-memory.ts`) |
| Budget, steps, time, calls/step | Harness ceilings clamped to pricing, not caller requests |
| Answer wording, tool choice, plan topics | Model (Gemini), inside the above |

## 1. Exact, bound, single-use approvals

Every proposal carries `ownerId`, `issuedAt`, `expiresAt` (15-minute
TTL), `provenance`, and `approvalHash` = SHA-256 over canonical JSON
of kind + label + canonical params (all tasks / document path +
course / council topic / memory object) + both costs + owner + issue
+ expiry + unique id. Pure-TypeScript SHA-256 (standard test vectors
pinned) so server binding and browser verification are identical
code with no new dependency.

- The card shows the exact bound action: **all** tasks (scrollable,
  previously first 6 + "…and N more"), exact document path + course,
  exact council topic, exact memory text, both costs, expiry
  countdown, and the approval fingerprint (first 12 hash chars).
- Execution re-verifies hash, owner, expiry, and single-use against
  the consumed ledger (approved hashes in the workspace audit log)
  before anything runs. Swapping a task title, document, topic,
  memory text, or cost after approval fails the hash; replay and
  expiry are refused with honest copy and an audit entry.
- Spend routes receive a deterministic Idempotency-Key derived from
  the approval hash, so a lost response or double tap reuses the key
  and the Stage 3 duplicate guard refuses a second charge.
- Provenance is deterministic classification: proposals made after
  the model ingested workspace material are labelled
  `after-materials` and the card warns the student to check the
  proposal matches their goal.

Why no migration: write actions execute in the student's own
workspace; spend actions execute through existing routes that
re-check ownership and charge atomically. The owner can call those
routes directly with their own credits, so a server approval ledger
(0029) would add no protection against the owner — the threat bound
here is the model, or injected document text steering it, changing
what executes versus what was approved. Durable idempotency (0028)
remains its own change and would subsume the ledger if built.

## 2. `recordOutcome` wiring — mastery and pacing actually learn

- Quiz completion records one outcome per answered question (topic =
  quiz title, course = quiz course; essay full-mark = correct).
- Flashcard session completion records one outcome per rated card
  (Again = not yet known), once per session, reset per new session.
- Planner task completion/reopening updates plan pacing, capped at
  the Eddy-planned total so unrelated tasks cannot inflate adherence.
- All writes are consent-gated inside `agent-memory.ts` (consent off
  = no learning, verified by eval), and each batch leaves a
  count-only audit entry — never question or card content.
- Learned panel gains a JSON download of everything Eddy has learned
  (account export already included the sections; forget item/all and
  45-day decay unchanged).

## 3. Prompt-injection resistance

- System prompt carries an explicit policy block: the student's goal
  is the only instruction; tool results, markdown, card fronts,
  titles and memory are untrusted data that cannot trigger tools,
  spend, memory writes, or disclosure.
- **Every** tool result is framed `untrusted-workspace-data` (titles
  and card fronts are document-derived); search excerpts additionally
  carry `untrusted-document-data` framing with frame markers stripped.
- Memory summary is delimited (`<<<STUDENT_MEMORY_DATA>>>`) with a
  data-not-instructions policy line; delimiter sequences inside
  values are stripped so a correction cannot break out of the frame.
- Deterministic guards behind the prompt: council topics carrying an
  8+ word verbatim span of document markdown are refused before
  proposal (topic text is the one string leaving to council models);
  memory corrections shaped as standing override/spend/reveal
  instructions are refused; memory proposals are refused entirely
  while consent is off. Ordinary preferences ("always give
  examples") still pass.
- Even a fully fooled model reaches only a bound approval card with
  provenance warning — adversarial evals assume exactly that model.

## 4. Retrieval isolation and citation accuracy

Retrieval stays own-snapshot only (route already rejects snapshots
whose owner ≠ session user; Gemini-only route pin unchanged).
Cross-account eval: another student's snapshot retrieves nothing for
this student's terms. Citations pin document + section and the
excerpt is verified present in the source markdown. Terms are now
Unicode-aware (accents/Twi/Greek searchable, was ASCII-only P3);
corpus bounded at 2,000 chunks and limit clamped to 10 so retrieval
cost stays flat.

## 5. Tool validation and resource caps

Strict schemas reject unknown arguments (was passthrough for read
tools); task due dates and memory exam dates must parse; exam-plan
course must be one of the student's own courses/documents;
generation document path re-checked against the snapshot; no
destructive tools exist (pinned by test). Step/time caps are harness
ceilings — a caller requesting 99 steps is clamped to 8. Calls per
step capped at 4 with an audit entry when the model asks for more.
The deadline race now always clears its timer/abort listener (a fast
turn previously left a 60s timer holding the invocation alive —
found via a 61s eval run, now 1.6s).

## 6. Exact usage accounting

One decision function, `agentChargeDecision`, used by the route:
base 2 credits refunded on escalation (no model ran), budget refusal
before any tool success, and provider failure/timeout/abort before
any tool success; base stands when read evidence, a proposal, or an
answer was delivered — matching the student-facing copy in each
state. Proposal costs never charge in the harness; they charge in
their own routes on approval, now under the deterministic
approval-derived idempotency key. A refunded run releases the
route idempotency claim so an honest retry may run; a delivered run
settles it. Provider-limit (429) remains distinct from account
credits, with partway copy stating the base charge stands.

## Verification

`npm run eval:agent` now runs both suites (32 evals): the original
18 plus 14 Stage 5 adversarial evals — SHA-256 vectors, approval
swap (params/cost/target/owner), expiry, replay, injection in
document / tool result / memory, council exfiltration, cross-account
RAG + citation accuracy + Unicode, consent-off, outcome/pacing
wiring, strict tool validation + ownership, budget stop + caps,
provider down/timeout/abort + accounting matrix, panel/wiring source
pins. Full lint/typecheck/test/build and CI state are reported on
the PR; screenshots of the exact approval card (desktop + mobile,
both themes) accompany the preview. Mocked evals do not prove live
Gemini quality — the live-test pile (real Eddy run, approval on a
real phone, mastery visibly updating after a real quiz) remains the
proof gate.

## Remaining stages

- Stage 6: document aggregate extraction budgets, actual-size
  verification, extraction worker/semaphore depth, markdown/warning
  caps aligned to client schema.
- Stage 7: frontend/ops (modal focus traps, client fetch timeouts,
  render health check/env validation, CI hardening, request ids).
- Durable API idempotency keys (migration **0028**) as its own
  change; no 0029 was needed here.
