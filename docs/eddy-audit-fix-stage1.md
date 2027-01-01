# Eddy audit fix Stage 1 — accounting honesty + consent handling

Preview only until Archilles merges. Base: main including durable
idempotency (95ae54e). No migration, no env vars, no manual steps.

- Displayed base credits now come from `agentChargeDecision` itself:
  a refunded failure renders 0 used; a mid-loop budget refusal where
  the charge stands renders 2 used.
- Step-cap runs (no final answer/proposal) and empty-answer runs
  refund the base charge; copy says so.
- The route verifies the refund RPC result before claiming
  "refunded". An unconfirmed refund surfaces as `refund-failed`,
  the charge is shown as standing with support guidance, and the
  idempotency claim settles completed so a retry cannot double-charge.
- Deterministic settings intent (consent on/off, show learned,
  forget guidance, settings help) is handled in the panel at zero
  credits, offline-safe, and intercepted server-side before charge/
  idempotency/model — never `propose_memory`. Patterns are narrow:
  study goals mentioning consent/memory still run normally.
  Forget guidance opens the controls; it never deletes by itself.
- Consent toggle is always visible above the collapsed learned
  panel; the guide (v3) teaches it. Consent-off retained patterns
  stay listed with download/forget controls and honest copy that
  turning learning off does not delete them.

Remaining audit stages: 2 guide truth, 3 approval integrity,
4 brain quality, 5 live evals/metrics — sequenced after merge taps.
