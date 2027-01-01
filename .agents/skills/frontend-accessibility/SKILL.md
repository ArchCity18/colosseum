---
name: frontend-accessibility
description: UI/UX, responsive design, WCAG, keyboard and screen-reader support, frontend performance and design consistency for Colosseum. Use for interface changes.
---

# Frontend Accessibility — Colosseum

## Ground truth
- Cream/green identity, light/dark/system themes on public and signed-in surfaces, no theme flash (pre-paint script). Design tokens in globals.css with budget tests; Eddy orb is the agent status system.
- Standards proven so far: 0px overflow 320–1440, tap targets at least 44px, inputs 16px (no iOS zoom), WCAG AA contrast both themes measured, reduced-motion still, focus trap/return in Eddy drawer.
- Archilles' bar: world class, exact alignment measured against the page, discoverability is part of done, no raw markdown visible, readable dark mode everywhere.

## Rules
1. New features get a named entry point where students look, not only a mode inside another tool.
2. Sweep both themes across shared-token surfaces and measure contrast; add regression pins.
3. Keyboard: visible focus, logical order, Escape closes, focus returns to the invoker; aria-live for async results (Eddy loop/answer).
4. Screen readers: labels on icon controls, roles for progress/status, alt text meaningful, headings in order. Physical iOS and assistive-tech proof named unproven until tested.
5. Responsive: measure bounding boxes and overflow at 320/360/390/430/768/1024/1440, safe-area insets, mobile tab bar never covers content or drawers.
6. States are designed, not defaulted: empty, loading skeleton, error with recovery, offline honest disable with reason.
7. Motion is a budget: pause when offscreen/hidden/panel open, freeze under reduced-motion, never lock input behind animation.
8. Microcopy warm and student-voiced, pluralisation correct, costs shown before the tap that spends.

## Verify
Screenshots desktop + mobile, light + dark, viewed before presenting; contrast and overflow measured, not eyeballed.

## Stage 7 additions
- Eddy guide (`src/lib/eddy-guide.ts` + `src/components/eddy-guide.tsx`): new students get the tour, existing get one offer, replay via Ask Eddy/Help/Settings; state in synced `guideState` section (schema v5, migration 0028). Spotlight targets carry `data-guide` attributes — keep them when renaming nav.
- One `useFocusTrap` hook for every modal; new modals must use it.
