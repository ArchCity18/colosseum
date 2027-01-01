# Engineering hardening — Stage 7: frontend, accessibility, ops + Eddy guide

Preview only until Archilles merges. Base: main `ee25a4a` (Stage 6).
Migration `0028_guide_section.sql` should run before merge if
possible; without it the tour state stays on-device and sync
reports honestly for that section only. Durable idempotency is
renumbered **0029** (0028 taken by the guide section, the next
migration actually applied — same rule as Stages 4 and 6).

Archilles added to this stage: *"also make eddy a guide for new
and existing users because there are complains for navigation …
like hello this is eddy, welcome to colosseum"*.

## Eddy guide (navigation complaints)

- Nine steps, Eddy narrating with the orb: welcome ("Hello, this
  is Eddy. Welcome to Colosseum."), Overview, upload
  PDF/PPTX/XLSX/photo, flashcards/quizzes, assistant + AI Council,
  Courses, offline/sync pill, credits (40/12/8 stated plainly),
  Ask Eddy.
- Spotlight ring on the real navigation target (`data-guide`
  attributes on sidebar links, mobile tab bar, sync pill, Ask Eddy
  button) when visible at that viewport; card centres/bottom-sheets
  otherwise. Skip / Back / Next, progress bar with
  `role="progressbar"`, arrow keys, Escape dismisses, focus trap
  with focus return, `aria-live` step body, reduced-motion still,
  44px targets, token colours both themes, no raw markdown.
- **New students** (empty workspace, never seen it): tour opens on
  the dashboard after a 2.5s re-check, so a returning student on a
  new device is not mistaken for brand-new before sync lands.
- **Existing students**: one gentle offer card ("Show me around" /
  "No thanks"), never a forced overlay, shown once per tour
  version.
- **Remembered per account**: `guideState` synced workspace
  section (schema v5, migration 0028). Completed/dismissed on one
  device is remembered on every device; included in account
  export, deleted with the account.
- **Replay anytime**: "Show me around" in the Ask Eddy drawer,
  Help (`/?guide=1`), and Settings ("Eddy's tour" card).

## Frontend / accessibility

- One shared `useFocusTrap` hook (focus in, Tab wraps, Escape
  closes, focus returns to invoker). Applied to the three modal
  surfaces that lacked it: course-library textbook modal, PDF
  viewer, document-markdown panel — keyboard and screen-reader
  users could previously tab into the page behind them. The Eddy
  drawer and workspace Modal already trapped; the guide uses the
  shared hook too.
- Removed the close X beside the Colosseum logo in the sidebar
  brand row (Archilles: unnecessary). The mobile drawer still
  closes via the menu toggle, scrim, Escape, or any nav link.
- Navigation clarity is the guide itself plus named replay entry
  points where students look (Ask Eddy, Help, Settings).

## Ops

- `render.yaml`: health check path `/welcome` → `/api/ping` (tiny
  body, version + Supabase/AI checks) so Render health and any
  keep-alive share one cheap target; `AGENT_ENABLED` kill switch
  and optional `SENTRY_DSN` documented in the blueprint.
- `.env.example` completed: every `process.env` name the code
  reads is now documented (judge/tiebreaker models, AGENT_ENABLED,
  SENTRY_ENVIRONMENT added). Names only, no values.
- `.github/dependabot.yml`: weekly grouped npm + GitHub Actions
  update PRs, so action versions can be pinned to full SHAs from
  reviewed updates instead of drifting on tags.
- `docs/ci/ci.yml` handover (integration cannot write workflows):
  adds `npm audit --audit-level=high` gate and a named agent-eval
  step. **Not live in CI until Archilles pastes it** over
  `.github/workflows/ci.yml`, same as `docs/ci/db-replay.yml`.
- Observability unchanged and already in place: structured JSON
  logs, optional env-gated Sentry (no user content), `/api/ping`
  version for deploy proof. No new dependency added.

## Keep-alive decision (recorded, Archilles to execute)

The cron-job.org job was auto-disabled three times with "Response
data too big" on GET `/api/ping`. Decision: switch the job to
**HEAD** `https://colosseum-mrle.onrender.com/api/ping` (200,
empty body — verified), re-enable, and require execution history
showing successes before claiming keep-alive works. A job merely
existing proves nothing. This is a two-minute dashboard change
only Archilles can make; until then cold starts remain possible
on the free tier.

## Evidence

- Tests: see PR (guide decision/state/copy/target pins, focus-trap
  wiring pins, migration pin). Lint, typecheck, production build.
- Screenshots: tour welcome/upload/Ask-Eddy steps, desktop +
  mobile, light + dark, 0px overflow, spotlight on real targets.
  Captured via a temporary preview harness rendering the real
  guide/launcher components and CSS (deleted before commit);
  signed-in dashboard first-run on a real device remains unproven.
- Migration 0028 not executed against production by Edison;
  `supabase/tests/stage7_guide_smoke.sql` added to db-replay.

## Remaining / honest limits

- Durable idempotency (0029) still its own change.
- CI audit gate + DB replay wait on Archilles pasting two workflow
  files; keep-alive HEAD switch waits on his cron-job.org edit.
- Live proof still owed: first-sign-in tour on a real account,
  existing-user offer, cross-device guideState sync, screen-reader
  pass, plus the standing live-test pile from earlier stages.
