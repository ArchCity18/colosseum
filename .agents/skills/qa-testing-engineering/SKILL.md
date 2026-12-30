---
name: qa-testing-engineering
description: Unit, integration, regression, end-to-end, security and database testing plus CI for Colosseum. Use for test strategy and verification.
---

# QA Testing Engineering — Colosseum

## Ground truth
- `tsx --test` over colocated `src/lib/*.test.ts` (explicit list in package.json — new test files must be added there or they silently never run). Agent evals via `npm run eval:agent`. CI `.github/workflows/ci.yml`: lint, typecheck, test, build on PRs and main.
- Suites pin behaviour, copy, quotas, contrast, design tokens, SQL invariants and provider-routing boundaries. Headless screenshots verify UI states; signed-in live behaviour is proven only by real use.

## Rules
1. Every bug fix lands with a regression test reproducing the user's real input (personal details removed).
2. Test the failure matrix: each provider down, quota vs timeout, partial charge matching delivery, malformed files, injection in documents, cross-account access, aal1 MFA session, direct RPC bypass.
3. Multi-user tests: creator, member, non-member, missing rows; auth round trips in the states users arrive in.
4. Long/accumulated input past limits, then the next action — poisoning bugs hide there.
5. SQL tests pin migration text invariants; they do not prove SQL executed. Label unexecuted migrations plainly.
6. Screenshots must show the change, both themes, mobile widths; motion proven by sampled state, reduced-motion still.
7. Never claim tests passed or CI green without executed evidence on the exact head; parse check JSON structurally, never substring-match.
8. Keep the live-test pile named: features shipped on tests/previews list their unproven signed-in behaviours until Archilles reports real use.

## Verify
Run the exact CI steps locally on the identical tree; report counts and failures verbatim.
