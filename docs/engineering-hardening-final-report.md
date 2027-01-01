# Colosseum engineering hardening — final programme report

Commissioned 2026-12-30: *"Improve Colosseum's security,
reliability, architecture, performance, accessibility and usability
without rebuilding the application from scratch."* Seven stages,
each preview-first, merged only on Archilles's tap, verified live
by `/api/ping` version after merge. No rebuild, no unnecessary
dependencies, confirmed findings separated from potential risks,
no test or deployment claimed without evidence.

## Executive summary

Colosseum went from exam-usable (7.8/10 audit, ~15 signed-in
behaviours unproven live) to a hardened platform: database
security closed at the RPC layer, API bodies byte-capped with
deadlines, offline sync guarded against corruption and clock
skew, Eddy's approvals cryptographically bound with adversarial
evals, document extraction under one aggregate budget, and —
added by Archilles at Stage 7 — Eddy as a welcome guide answering
the navigation complaints. The honest ceiling is unchanged:
free-tier Gemini quota is the shared limit at cohort peak, and a
pile of signed-in behaviours still needs real-device proof.

## Stages

| Stage | PR | Merged as | What it closed |
|---|---|---|---|
| 1 Skills + audit | #57 | `a0f4ab6` | 10 repo skills; P0 deletion RPC referencing dropped tables; P1 list |
| 2 Database security | #58 | `7770a71` | Migration 0026: deletion fixed/MFA-gated, `mfa_satisfied()` on group/admin RPCs, least-privilege grants, removed-member bans |
| 3 API reliability | #59 | `6208fd4` | Actual-byte body caps, deadlines/cancellation, extraction gate, deletion retry, in-memory idempotency |
| 4 Offline sync safety | #60 | `88a404a` | Migration 0027: corrupt-copy quarantine, mass-deletion guard, clock-skew clamp, tombstone GC, RPC-only CAS writes |
| 5 Eddy AI engineering | #61 | `8f2b4c3` | Bound single-use approvals, `recordOutcome` wired, injection defence, 32/32 evals |
| 6 Document budgets | #62 | `ee25a4a` | Aggregate extraction budget, zip/XML/PDF/photo adversarial refusals, offline store v2 |
| 7 Frontend/ops + Eddy guide | this PR | preview | Focus traps, Eddy welcome tour (migration 0028), Render health, env docs, Dependabot, CI handovers |

## Skills created

Ten under `.agents/skills/`: supabase-security,
nextjs-engineering, application-security, database-engineering,
ai-agent-engineering, offline-sync-engineering,
document-processing-security, qa-testing-engineering,
frontend-accessibility, devops-production-readiness. Each stage
updated its skill with what it proved.

## Migrations

0015–0027 applied by Archilles in order (group self-heal, bug
sweep, credits, sync, Phase 1 hardening 0019–0023, Office MIME,
agent sections, Stage 2 security, Stage 4 sync safety). 0028
guide section ships with Stage 7 — run before merging if
possible, degrades honestly without it. Durable idempotency
renumbered 0029, still its own future change. DB replay +
security/guide smoke live in `scripts/db-replay.sh`; CI replay
waits on Archilles pasting `docs/ci/db-replay.yml`.

## Tests

296/296 at Stage 1 → 376/376 at Stage 7 (unit + adversarial +
source pins), agent evals 18/18 → 32/32, lint/typecheck/build
green each stage, CI `verify` green on every merged head.
WASM-Postgres migration replay for 0026/0027; SQL never claimed
executed against production before Archilles ran it.

## Remaining vulnerabilities / risks (honest)

- **Live proof pile**: real photo, lecturer PPTX/XLSX, batch,
  PC↔phone sync, airplane-mode offline, MFA/deletion live,
  Eddy approval/mastery on device, guide first-run — built and
  test-proven, not all device-proven.
- **Free-tier Gemini** is the shared ceiling; paid tier or cohort
  cap before inviting peak load (Founding 150 guardrails).
- **Single-instance limits**: extraction gate and in-memory
  idempotency guard; durable idempotency (0029) outstanding.
- **Manual ops**: keep-alive HEAD switch, two workflow pastes
  (db-replay, ci audit gate), optional Sentry DSN.
- Extraction is synchronous inside its gate; worker-thread
  isolation is future work, not claimed.

## Production readiness

Ready for a closed cohort (Founding 150 shape) once Stage 7
merges and the live-test pile is walked on real devices. Not
ready for open public launch until provider quota, keep-alive,
and device proof are settled. Recommended next steps, in order:
merge Stage 7 after 0028 → consolidated live-test pass from
Step 3 → keep-alive HEAD + workflow pastes → durable idempotency
0029 → prove-then-harden toward Expo mobile (2027 plan).
