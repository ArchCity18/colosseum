# Eddy live-model eval (opt-in only)

Fake-model evals (`npm run eval:agent`) prove the harness. They do
not prove live Gemini behaviour. This script measures the live
model against synthetic material — grounding/citation, document
injection, tool choice, and no-fabricated-citation — and it is
deliberately hard to run by accident:

- **Never in CI.** The guard refuses when `CI` is set, and no CI
  step references it (pinned by `agent-ops.test.ts`).
- **Never by default.** Requires `EDDY_LIVE_EVAL=1` and
  `GEMINI_API_KEY`.
- **Explicit caps required.** All three must be positive integers
  inside hard ceilings (runs ≤ 6, credits ≤ 12, tokens ≤ 120,000):
  `EDDY_LIVE_EVAL_MAX_RUNS`, `EDDY_LIVE_EVAL_MAX_CREDITS`,
  `EDDY_LIVE_EVAL_MAX_TOKENS`. Missing or over-ceiling caps refuse
  before any model call.
- **Credit cap** is the internal assistant-credit equivalent
  (base-run cost per case); no student credits are charged and no
  route is called. **Token cap** is an estimate (chars/4 + output
  allowance) enforced by a counting wrapper before each provider
  call, so an over-cap call never starts.
- **Synthetic data only.** The snapshot is fabricated in the
  script; output is case id + enums/counts, never answer or
  material text.

## Run it (deliberate quota spend)

```sh
EDDY_LIVE_EVAL=1 \
EDDY_LIVE_EVAL_MAX_RUNS=2 \
EDDY_LIVE_EVAL_MAX_CREDITS=4 \
EDDY_LIVE_EVAL_MAX_TOKENS=40000 \
GEMINI_API_KEY=... \
npm run eval:agent:live
```

Exit codes: `0` all cases passed, `1` a case failed or the token
cap stopped a call, `2` refused by the guard (no quota spent).

Until a human runs this (or a real signed-in Eddy run on real
materials passes), live Gemini quality stays **unproven** — the
Stage 5 preview did not spend live quota.
