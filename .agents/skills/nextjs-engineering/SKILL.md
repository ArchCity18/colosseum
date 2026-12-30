---
name: nextjs-engineering
description: Next.js 16 App Router, React 19, TypeScript, API routes, data fetching, errors and performance for Colosseum. Use for any app, route or component change.
---

# Next.js Engineering — Colosseum

## Ground truth
- Next.js 16.5, React 19.2, TypeScript strict, Tailwind 4, Zod 4. This Next version has breaking changes: read `node_modules/next/dist/docs/` before writing code (repo AGENTS.md).
- Deployed on Render, merge to main auto-deploys. `/api/ping` returns version + checks; merged, deploying and live are three states — prove live with a marker unique to the new version.
- API routes under `src/app/api/*`; shared server logic in `src/lib/*-server.ts`; domain core is framework-free TypeScript with colocated `*.test.ts` run by `tsx --test` (list in package.json — add new test files there).

## Rules
1. Server components by default; client components only for interaction. No provider keys ever reach the client bundle.
2. API routes: origin check, cookie-or-bearer auth fail-closed, bearer MFA re-check, actual byte-capped body reading (never Content-Length alone), Zod validation, structured JSON errors with honest codes (`provider_rate_limit` vs `account_credit_limit`).
3. Never report saved/charged/generated success the underlying call did not confirm; partial charges disclosed.
4. Long AI answers must not poison follow-ups: cap message and history sizes, truncate in prompt.
5. No `dangerouslySetInnerHTML` for model output; render through the safe markdown renderer, no raw markdown artefacts visible.
6. Profile before rewriting: realistic largest fixture, phone width, CPU throttle, median of runs. Require compute evidence before WASM/second service.
7. Public copy is part of the feature: homepage, FAQ, help, privacy, terms updated together; quota copy has one source and tests pin it.
8. Preview first with screenshots that show the change, both themes, mobile; merge only on Archilles' tap.

## Verify
`npm run lint && npm run typecheck && npm test && npm run build` — the exact CI steps. Claim CI green only from check runs on the merged head.
