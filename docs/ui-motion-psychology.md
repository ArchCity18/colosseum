# UI motion + psychology (2027-01-02)

Research context (principles only; no code or assets copied):
Subframe Motion (subframe.com/motion), Transitions.dev,
useLayouts, Motion Brew. Synthesis: one token scale, close faster
than open, small travel (4–8px frequent), capped stagger (40ms,
total under ~300ms), subtle scale (0.97 press / 0.98 pop),
transform/opacity only, hover for fine pointers, press for touch,
reduced-motion removes travel while keeping state feedback.
WebGL/parallax/ambient motion rejected for study flows: battery,
distraction, low-end Android cost.

Psychology mapping:
- Hick: one clear primary action; motion never competes with it.
- Fitts: targets stable and >=44px; press scale confirms the tap.
- Recognition: selected nav indicator settles in and stays.
- Progress: bars ease 600ms to the true value, never overshoot truth.
- Peak-end: success notices settle once (500ms), no confetti loop.
- Cognitive load: page stagger capped at 5 children; content is
  visible even if animation fails.
- Trust: exact costs/approvals unchanged; motion explains state,
  never hides it.

Implemented in src/app/motion.css (CSS-only, zero dependencies):
tokens 120/150/250/360/500ms, page rise, press feedback, fine-pointer
hover lift + arrow slide, origin-aware menu/modal pop, nav indicator,
progress easing, instant focus ring, 68ch reading measure, grid rhythm.
