# UI/UX implementation report — Stage 1 (2027-01-02)

Scope per brief staged order: dashboard + navigation + shared motion
tokens only. Identity preserved: warm ivory, forest green, muted sage,
Inter + Fraunces, light/dark. No libraries added, no code/assets copied
from Subframe Motion, Transitions.dev, useLayouts or Motion Brew —
principles only.

## Audit (highest impact)
Dashboard offered eight equal quick actions plus a Study-group primary
regardless of what needed attention (Hick/cognitive load). Sidebar
selected state had no aria-current. Motion timings were scattered
per-component with no shared token scale.

## Changes
- Dashboard: one dynamic primary action — due flashcards first, then
  nearest task/planner, then upload a document. Quick actions cut
  8 → 4 recognisable starting points; rest stays in navigation.
  Stat grid labelled "Where you stand". Real workspace data only,
  empty states unchanged, no invented metrics, no guilt/streak copy.
- Navigation: aria-current="page" on selected sidebar items (mobile
  tab bar already had it); selected indicator settles in.
- Shared motion tokens in src/app/motion.css: 120/150/250/360/500ms,
  40ms capped stagger, press scale 0.97, fine-pointer-only hover lift,
  origin-aware menu/modal pop, progress easing to true value, instant
  focus ring, 68ch reading measure. transform/opacity only, no
  infinite decorative animation, no WebGL/parallax.
- Psychology: Hick, Fitts (stable >=44px, press confirms), recognition
  over recall, progress, peak-end success settle, cognitive-load cap,
  autonomy/trust (costs and approvals untouched).

## Accessibility
Reduced-motion removes travel/stagger/pop while state feedback stays;
focus-visible ring immediate; hover motion gated to fine pointers so
touch targets never move; themes untouched (token colours only).

## Screenshots
Local production build, welcome + login at 1440x900, 1280x800,
768x1024, 390x844 (~/workspace/colosseum-motion-screenshots/).
Before/after static layout is intentionally near-identical — Stage 1
motion is temporal; dashboard hierarchy change needs signed-in proof.

## Tests
Lint, typecheck, full test suite and production build run locally;
motion contracts pinned in src/lib/design-tokens.test.ts (motion contracts).

## Remaining
Stages 2–6 per brief: flashcards, Academic Intelligence, Eddy states,
shared components, remaining screens/mobile. Signed-in dashboard and
real-device motion proof owed post-merge. CI status on PR head to be
confirmed in GitHub (connector cannot read check runs).

## Stage 2 — Flashcards (2027-01-02)
Flip 620→520ms on shared --motion-flip token; rating panel rises once after reveal; next card settles; numbered 1–4 rating keys with visible hints; "N to go" progress; session summary rating breakdown; sr-only live status. Psychology: immediate feedback, recognition, self-efficacy, autonomy; no bounce/guilt. Reduced-motion: instant swap, no travel. Existing SRS/confidence/keyboard/touch preserved.

## Stage 3 — Academic Intelligence (2027-01-02, preview only)
Audit: Overview showed four equal metrics plus grade distribution,
classification and FGPA all at once; a lower term was red ("Declining",
"Needs attention", red "high priority", red infeasible projection);
charts distinguished term vs cumulative by colour only with tooltip-only
values; provenance (recorded/entered/calculated/projected) was implicit;
academic CSS still used Montserrat, tabs were 40px, icon buttons 30px.
Changes: summary-first hero — calculated CGPA (Fraunces) beside the
entered target, gap explained in plain words, one primary action
("Test a what-if" / "Set a target"); labelled 0–scale bar with a diamond
target marker named in words; three supporting metrics (credits
completed, latest term GPA, trajectory in neutral words, never red);
course/classification/FGPA detail and a provenance glossary behind
details disclosure; Performance leads with a plain-language summary,
solid-vs-dashed legend, chart-as-table, course comparison on demand with
value-labelled bars and a data table; Predictions reframed as What-if
with projected/hypothetical tags, neutral infeasible wording with a
next adjustment, projected delta vs today; Improvement uses "Start
here / Also useful", autonomy copy, evidence labelled as entered
results; entry badges name their source; real tablist (aria-controls,
roving tabindex, arrow/Home/End keys); 44px tabs and mobile targets;
Montserrat removed from academic CSS; shared motion tokens for detail
reveal, scale fill and tab press, all stilled under reduced motion.
Psychology: cognitive-load cap, progressive disclosure, self-efficacy
without shame, autonomy, recognition over recall. No invented data, no
guaranteed/official claims, no new dependencies. Dead CSS removed:
.ai-cgpa-progress, .ai-simulation-label.
Tests: src/lib/academic-ui.test.ts (9 contracts) added to npm test.
Screenshots: harness-labelled fixture renders (temporary route, deleted
before commit) at 1440x900, 1280x800, 768x1024, 390x844 plus dark and
Performance/What-if/Improvement, 0px overflow measured, in
~/workspace/colosseum-ui-stage3-screenshots/. Signed-in and real-device
proof owed; CI status to be read on the PR head, not assumed.
Remaining: Stages 4–6 (Eddy states, shared components, remaining
screens/mobile); dashboard "Performance direction" copy is Stage 1
surface, untouched here.

## Stage 4 — Eddy states (2027-01-02, preview only)
Audit: Eddy had four states (idle/thinking/done/escalation). A failed
run fell back to idle, a failed approved action still showed "done",
a live approval card had no state of its own, an executing approved
action looked the same as thinking, refused-budget/step-cap/failed
results all rendered as done, and closing the drawer reset the
launcher to idle while the panel still showed the result — button,
orb, header and live region could disagree. Approval cards showed
the action and costs but never said why, what would change, or what
declining does, in so many words.
Changes: one pure derived state (`src/lib/eddy-state.ts`) drives orb,
top-bar Ask Eddy button (label, dot, aria-label), drawer/panel header,
state pill and the aria-live status line. Seven states — idle,
thinking (run in flight), working (approved action executing),
awaiting-approval (live card waiting), completed (real success only),
failed (run/action failure, step-cap), needs-intervention
(escalation, budget refusal, expired/revoked/blocked card). Declined
cards return Eddy to idle; nothing declined/expired/revoked/blocked
or failed ever reads as completed, and only thinking/working animate
as running — waiting and settled orbits hold still. Orb faces/badges
distinct per state (pause, check, cross, "?", working dots) so state
is never colour alone; degraded fallback is named in the status line
with refund wording taken from the result's own refund status
(refunded vs refund-unconfirmed/charge-stands). Approval cards now
answer in order: what Eddy wants to do, why (purpose per kind, no
invented specific reason), what it will change (and what it will
not), exact cost (including the 0-credit case in words), and what
happens if the student declines; card eyebrow names its own state
(awaiting/working/completed/declined/blocked/expired/revoked).
Approval gates, hash binding, expiry, provenance, deterministic
settings, accounting copy and costs untouched. Motion on Stage 1
tokens; pause when panel open/offscreen/tab hidden and reduced-motion
stillness preserved; 44px targets and both themes unchanged; no new
dependencies, no guilt/urgency mechanics.
Tests: `src/lib/eddy-state.test.ts` (derivation matrix) added to
`npm test`; eddy-ui/rendered contracts extended; one Stage 3
academic-ui assertion fixed to find its own reduced-motion block
instead of assuming it is last in motion.css. Local Node 24:
lint clean, typecheck clean, 475/475 tests, 51/51 agent evals,
production build clean. CI green unclaimed (connector cannot read
check runs; pre-existing CI verify red on main, CI Node 20).
Screenshots: harness-labelled fixture renders (temporary route,
deleted before commit; local dev server, reduced-motion emulated)
of all seven states plus the approval card at 390x844 and 1440x900,
light and dark, 0px horizontal overflow measured, in
~/workspace/colosseum-ui-stage4-screenshots/. Headless animation
timeline stayed frozen, so motion is verified by computed animation
assignment per state, not sampled movement. Signed-in, live-model
and real-device proof owed after Archilles reviews the preview.
Remaining: Stages 5–6 (shared components, remaining screens/mobile).

## Stage 5 — Other study screens (2027-01-02, preview only)
Scope: quizzes, courses, textbook, groups, settings (brief §8–10).
Dashboard/flashcards/academic/Eddy untouched beyond shared
44px-target consistency. Identity, tokens, light/dark and Stage 1
motion tokens preserved; no new dependencies; groups kept a study
room, not a social feed; no invented data, guilt or urgency copy.
Audit: quiz/textbook/course-shelf/group lists had no search and no
grouping (course search existed only inside a shelf); document rows
showed seven equal actions; course/group loading was a footnote or
spinner and course errors had no retry; the groups load error was
shown twice; the members panel pushed the conversation down;
reaction/composer/member controls were 26–32px; any non-full quiz
score rendered in the error style; per-question review was one long
list; textbook copy failure was silent; settings was one flat stack
of six cards with a wall of storage text and the delete action
buried inside it; several shared controls were 38–42px.
Changes: one shared search pattern (`StudySearch` + pure
`src/lib/study-search.ts`: every term must match, polite result
count, clear exit, named no-results state) on quizzes, textbook
chapters, course shelves, inside a course, and groups; quizzes and
chapters grouped by course with counts; one obvious primary per
card/screen (Sit the paper / Read chapter / Read document), with
document secondary actions, group members, quiz per-question
review and settings storage detail behind progressive disclosure;
named aria-busy loading skeletons (including lazy-chunk fallbacks
for courses/quiz/textbook reader), course error with Try again,
groups error shown once; quiz feedback announced politely and the
non-full result reframed as a calm review state, never error red;
settings grouped Learning / Security / Your data with a jump nav
and a named danger zone; textbook copy success/failure announced
with the Download fallback; 44px targets across shared buttons,
icon/delete, back links, notices, reactions, composer, member
controls and settings jump links; 16px search/composer inputs on
phones; textbook contents become wrap chips on phones. Motion on
Stage 1 tokens (finite skeleton settle — the design-token contract
forbids infinite animation — disclosure/feedback settle, press
confirm), all stilled under reduced motion. Offline cache v4 → v5
for the new shell CSS. No migration, env or manual steps.
Tests: `src/lib/study-search.test.ts` (13 contracts: filter/group
units, per-screen search/loading/error/disclosure, 44px, motion,
cache, no guilt copy) added to `npm test`.
Screenshots: harness-labelled fixture renders (temporary route,
deleted before push, verified absent) of all five screens at
390x844 and 1440x900, light and dark, 0px horizontal overflow
measured in all 20 combinations, in
~/workspace/colosseum-ui-stage5-screenshots/. Not signed-in proof;
group room, real account data and real-device checks owed.
Remaining: Stage 6 (shared-component/mobile refinement pass and
signed-in proof of Stages 1–5); CI green unclaimed (connector
cannot read check runs; pre-existing CI verify red on main).

## Stage 6 — shared components (2027-01-02)
Audit: generic focus ring defined six times with conflicting values
(gold in design.css, 2px green elsewhere, 3px in motion.css) and
inputs weaker than buttons (`outline:none` focus rules); disabled
opacity 0.55 vs 0.72 vs 0.48; unconditional hover lift in older
layers stuck on touch; sub-44px academic fields/tabs, council tabs,
confidence picker; app-loading skeleton shimmered infinitely; no
`aria-invalid` styling anywhere. No toast system exists — inline
announced notices already serve; inventing toasts is scope creep.
Fix (net-deleting): one canonical layer at the end of motion.css —
3px green focus for every control incl. inputs, disabled 0.65
readable, `[aria-invalid]` danger border+ring (text beside it in
real forms, never colour alone), `[aria-busy]` progress cursor,
44px stragglers, hover lift removed under `(hover:none)`, finite
app-loading skeleton. Duplicate generic focus/disabled rules deleted
from globals/design/modern/mobile-responsive/study-ui. Psychology:
recognition (same signal everywhere), trust, Fitts, calm.
CI: handover `docs/ci/ci.yml` now pins Node 24 (the version local
gates pass on) and engines floor raised to >=20.19.0; neither is
claimed to fix the CI red until a run log is seen — the workflow
paste remains Archilles's manual step (integration cannot write
`.github/workflows/`), edit the existing ci.yml in place.
Evidence: lint/typecheck clean, 490/490 tests (2 new Stage 6
contracts), evals 51/51, production build green, deps +0.
Screenshots: harness-labelled fixture with real CSS, 390x844 light
and 1440x900 dark, in ~/workspace/colosseum-ui-stage6-screenshots/.
Not signed-in proof. UI brief Stages 1-6 complete pending merge;
signed-in/real-device proof of Stages 1-6 still owed.

Button borders follow-up (Archilles, 2027-01-02, same PR #89):
audit of primary/secondary/ghost/danger/icon/tabs/chips in both
themes found secondary/danger/council borders at 1.47:1 (near-
invisible), council chips 1.5px vs 1px elsewhere, Eddy approve/
decline 14px radius vs pill elsewhere, danger text overridden to
ink by a later layer, active tab borderless, icon/delete targets
with no hover edge. Fix: tokens --btn-border-width/--btn-border/
--btn-border-danger in globals.css (light #7d8f80 = 3.44:1 on
white, dark #64766a = 3.35:1 on panel; danger #c47a72/#a3655f),
one canonical border layer at the end of motion.css (pill radius,
hover border deepens to green/danger on fine pointers only, ghost
quiet until hover, active tab/chip bordered), council 1.5px
borders and the duplicate modern.css secondary definition deleted.
Before/after harness screenshots (fixture, real CSS, 390/1440,
light/dark) in ~/workspace/colosseum-button-screenshots/.
