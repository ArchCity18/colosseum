---
name: devops-production-readiness
description: CI/CD, deployment, environment configuration, monitoring, logging, reliability and build optimisation for Colosseum. Use for release and operations work.
---

# DevOps Production Readiness — Colosseum

## Ground truth
- Render hosts the Next.js app, merge to main auto-deploys, Supabase is database/auth/storage, Gemini + Groq keys in Render env. `/api/ping` returns version, uptime and Supabase/AI checks; HEAD supported for keep-alive.
- CI: lint, typecheck, tests, build; contents-read permissions; concurrency cancel-in-progress.
- Observability: structured JSON logs, optional env-gated Sentry envelope (no PII by construction), kill switch `AGENT_ENABLED=false`.
- Known fragility: free-tier provider quota is the shared ceiling at cohort peak; keep-alive job history must prove executions, a job merely existing proves nothing; cold starts read as broken to students.

## Rules
1. Merged, deploying, live are distinct; prove live with a version-unique marker or /api/ping version, cache-busting, plain URL.
2. Manual steps sequenced before merge: migrations in order, env vars named without values, verification after each.
3. Environment config documented in .env.example with names only; secrets never in repo, logs, screenshots or chat.
4. Reliability before raw power: buy/raise limits only when users feel pain; provider-limit errors honest and charge-free; queue or cohort-cap before peak invitations.
5. Monitoring: health endpoint tiny and cheap, failure notifications on, error visibility not dependent on a student emailing.
6. Rollback path known before risky merges: revert commit, migration reversibility or forward-fix, feature kill switches for agent/AI surfaces.
7. Build optimisation measured: bundle and route sizes watched, no dependency added without size/security justification, exact version pins.
8. Backups and account deletion/export paths tested; deletion idempotent and recoverable across storage and database partial failures.

## Verify
Post-merge: ping version matches merge commit, marker serves, checks green on the merged head. Report only the state evidence supports.

## Stage 7 additions
- Render health check is `/api/ping`; keep-alive must use HEAD on the same URL and prove executions.
- Workflow files cannot be written by the GitHub integration: handovers in `docs/ci/` (db-replay, ci audit gate) wait on Archilles pasting; never claim them live in CI before that.
- Dependabot proposes npm + Actions updates; pin actions to full SHAs from reviewed updates.
