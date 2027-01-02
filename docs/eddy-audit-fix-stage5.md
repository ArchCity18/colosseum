# Eddy audit fix Stage 5 — proof

Preview only until Archilles merges. Fixes audit P1 11/12 and the
kill-switch / rendered-a11y P2s. **No migration, no new env vars
required.** Optional: `AGENT_ENABLED` (existing) now parses
tolerantly; live-eval env vars are opt-in only (below).

## What changed

- **Live-model eval, opt-in only** (`scripts/eddy-live-eval.ts`,
  `npm run eval:agent:live`, docs `docs/eddy-live-eval.md`).
  Refuses unless `EDDY_LIVE_EVAL=1` + `GEMINI_API_KEY` + explicit
  caps for runs/credit-equivalent/estimated tokens inside hard
  ceilings (6 / 12 / 120k), and refuses in CI outright. Token cap
  is enforced before each provider call; synthetic snapshot only;
  output is case id + enums/counts. Fake-model evals stay the
  default (`eval:agent`, in `npm test`). **Not run for this
  preview — no live quota spent; live Gemini quality remains
  unproven until a human runs it or a real signed-in run passes.**
- **Structured run metrics** (`src/lib/agent-ops.ts`): one
  `agent.run` record per run/approval with run id, stage, status,
  error class (reconstructed from minimised audit kinds), actual
  model + attempts (reported by the Gemini adapter per attempt,
  so fallback use is visible), steps, tool successes, proposal
  count/costs, base charged, charge outcome
  (charged/refunded/refund-failed/no-charge), latency ms + bucket,
  degraded, confidence, citation count, budget. The builder only
  accepts enums/numbers and allowlists every string — goal,
  document, label and topic text have no field to land in; tests
  pin the exact field set and hostile-input dropping.
- **Rendered a11y tests** (`src/lib/eddy-rendered.test.tsx`, no new
  deps): panel, approval card (live/expired/revoked/offline/busy/
  decided) and every main + section guide step are server-rendered
  and checked for roles, labels, label/id wiring, autofocus title,
  progressbar values, live regions, disabled states and decorative
  aria-hidden. 44px targets, focus ring, overflow guards and
  token-pair usage are pinned against the rendered classes'
  CSS; AA contrast ratios stay measured by `eddy-ui.test.ts`.
  Physical-device/assistive-tech proof is still a live check.
- **Kill switch, tested + revoking.** `AGENT_ENABLED` parses
  case/whitespace-tolerantly (`false/0/no/off/disabled`), unset
  means on, and an unrecognised value fails closed instead of the
  audit's exact-string fail-open. Disabled state is honest in the
  panel (banner, paid triggers disabled, settings/learned panel
  still work, no charge). Already-issued proposals are revoked:
  local claims are refused at `/api/agent/approval` (settle stays
  allowed so in-flight claims release), and spend executions
  carrying the `x-eddy-approval` header are refused before
  claim/charge in study-set/textbook/assistant routes; the card
  shows the revoked state with no approve button. The header is
  not a boundary against the account owner (they can spend their
  own credits directly) — it stops the honest client path, which
  is the only path a document-steered proposal can take. Expired
  proposals already refused; now pinned by test.
- **Hotspot split, measured.** Snapshot build/parse/truncation
  moved `agent.ts` → `agent-snapshot.ts` (re-exported, behaviour
  unchanged; panel/route import it directly): `agent.ts`
  1,420 → 1,183 lines. Approval card extracted from the panel
  (853 → 803) and guide card from the guide (381 → 298), which is
  what makes the rendered tests possible.

## Bloat report

- LOC: net +1,133 including tests/docs/script. Production new
  code is `agent-ops.ts` (272) + live-eval script (154); snapshot
  (250) and cards (238) are moves, not additions. Tests +348,
  docs +43.
- Dependencies: **0 added**.
- Bundle: client JS 1,809,935 → 1,813,191 bytes (+3,256, +0.18%,
  same build command before/after).
- Dead removed: exact-string `agentEnabled` body, duplicated
  proposal-label/card markup in the panel, guide-card markup in
  the guide component. No other dead code found in touched files.
- Duplication: one shared metric builder + disabled body across
  five routes; contrast token resolver deliberately not duplicated
  (rendered test pins class→token, eddy-ui pins ratios).

## Manual steps (Archilles)

1. Merge when ready — no SQL, no env change needed.
2. Optional proof, deliberate quota spend: run the live eval with
   tiny caps (see `docs/eddy-live-eval.md`), or do one real
   signed-in Eddy run on real materials.
3. Optional kill-switch check: set `AGENT_ENABLED=off` on Render,
   confirm the panel banner + a proposal card revoking, then
   unset it.

## Remaining

Live Gemini quality unproven (above). Route handlers are pinned
at the seam (check order) rather than executed against a signed-in
session; signed-in behaviour, 320px drawer and assistive-tech
proof remain live checks. Audit stages 1–5 are then complete;
remaining audit items are the P3/tool-coverage list.
