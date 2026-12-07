# Colosseum codebase audit — Phase 1

Audit date: 7 December 2026  
Repository: current workspace checkout  
Scope: source and migration review only; no Supabase project credentials were present in `.env.example`, and no database was contacted.

## Summary

This repository is a polished frontend prototype with a useful first Supabase schema, not yet a connected collaborative platform. The dashboard has a server Supabase client and attempts to read a subset of tables when credentials and a session exist. Most feature pages still use `localStorage`; registration, password reset, email verification, protected routes, persistent feature workflows, OCR, Gemini and realtime chat are not implemented. The first migration contains an immediate vector-extension ordering defect and several authorization concerns that need forward-only corrections before production use.

## Implementation matrix

| Area | Current implementation | Problems | Required correction |
|---|---|---|---|
| Dashboard | Server component reads memberships, tasks, messages and course count if signed in; visual workspace shell otherwise. | Study activity and mastery are placeholders; messages query is not scoped to memberships; academic metric is not connected to academic rows; status copy may overstate consent configuration. | Scope every query to the current user's authorized data; show only measured values; connect verified academic records and explicit consent before academic cross-analysis. |
| Authentication | Supabase browser/server clients; login form invokes `signInWithPassword`; profile bootstrap trigger in migration. | No signup, email confirmation, reset, callback handling, sign-out server refresh, or route-level protection. No `proxy.ts`; server page renders preview without auth. | Complete Supabase SSR session refresh per installed `@supabase/ssr` guide, implement server validated signup/login/reset/callback flows, and authorize every server operation. |
| Study groups | Local create/list/join-code UI; SQL tables, membership and invite token hash exist. | Group state and codes are local only; join-code lookup only sees this browser's groups, doesn't add a membership; group detail is local. DB admin policies permit risky flows, and no secure redemption RPC exists. | Implement transactional invite redemption and membership workflows in Supabase; close role escalation and last-admin gaps; add RLS tests. |
| Courses | Local course CRUD UI; SQL `courses` table is group scoped. | Local courses are not group-associated and do not persist; dashboard course count is global query under RLS. | Bind course CRUD to authorized group membership and keep group learning courses distinct from academic records. |
| Resources | UI records selected file metadata locally. | File content is not uploaded; no signed download, preview, search, or server validation. Storage policy assumes a path layout and UUID conversion that need validation. | Upload to private Supabase Storage, persist metadata, enforce membership and path constraints, validate MIME/size server-side. |
| Flashcards | Local decks/cards, flip and navigation. | No edit, persistent DB sync, review event, difficulty, or spaced repetition. | Persist decks/cards/reviews with owner and group policies; implement review scheduling and event recording. |
| Quizzes | Local single-question multiple choice creation and attempt display. | No persistence/history; grading happens in browser; answer keys are readable under current question select policy for shared quizzes. | Keep answer keys server-side or restrict client reads; grade and persist attempts in authorized server workflow. |
| AI assistant | Honest not-connected screen. | No provider abstraction, Gemini call, ingestion, chunking, retrieval, rate limits, usage records, or source citations. | Implement server-only Gemini provider and controlled document pipeline after resource access rules and usage limits are defined. |
| Academic Intelligence | Local result entry; `academic.ts` has credit-weighted GPA/CGPA and projection helpers; small manual reference checks. | Results are unverified local inputs; no upload/OCR/review workflow, institutional grading schemes, persistence, analysis, or goals. | Implement document upload and human verification, configurable schemes, persistent private records, tested calculations and clearly labeled estimates. |
| Study planner | Local tasks and completion state; SQL table exists. | Not synced, no sessions or course-backed task workflow. | Persist user tasks and sessions with row ownership and explicit completion transitions. |
| Database | One initial migration defines profiles, groups, learning, academic, tasks and document chunks. | `vector(768)` is declared without enabling `vector`; tables lack consistent update timestamps/triggers and some supporting indexes; some planned schema elements are absent. | Add idempotent forward migration(s), enable extensions before vector use on fresh installs, review indexes/FKs and migration behavior in a disposable Supabase project. |
| Security | RLS enabled on most tables, helper functions, profile trigger, private Storage bucket, academic ownership policies. | Public profile select to all authenticated; shared quiz questions expose answer keys; group membership insert allows creator self-promotion through a policy path; no secure invite redemption; last-admin trigger doesn't guard INSERT and references `NEW` unsafely on DELETE; storage rules require validation. | Tighten least-privilege policies, use trusted database functions for role/invite transitions, protect answer keys, and test with multiple auth roles. Never use service-role keys in client code. |

## Repository facts checked

- Dependencies are pinned in `package.json`/lockfile: Next.js 16.5.0, React 19.2.0, Supabase SSR 0.8.0, Supabase JS 2.89.0, Zod 4.1.12. No test runner is installed; `check:academic` runs six bespoke calculation checks.
- Routes exist for overview, groups, group detail, courses, resources, flashcards, quizzes, assistant, academic, planner, settings, help, and login. No `src/app/api` routes or server actions exist.
- `.env.example` contains empty Supabase URL/anon key and service role/Gemini key names. No real credentials are in this file; this audit did not inspect or print any `.env.local` secret values.
- `README.md` accurately describes the workspace as a frontend shell and says feature sync, OCR, Gemini and realtime chat are not enabled.
- Existing UI uses Montserrat, warm white, charcoal and sage/green. Retain that visual system.
- Installed Next.js 16 docs reviewed: `node_modules/next/dist/docs/app/guides/authentication.md`, `app/guides/backend-for-frontend.md`, `app/getting-started/proxy.md`, and `app/api-reference/functions/cookies.md`. Next.js 16 uses `proxy.ts` (not middleware) for optimistic request checks; authorization must still happen at the data operation.

## Prioritized repair plan

1. **Phase 1 — done in this change:** document this audit; apply safe dashboard query/display fixes; add a forward migration for vector availability and privilege corrections; run lint, typecheck, calculation checks and build.
2. **Backend/auth foundation:** configure a disposable Supabase project, verify migration application there, implement SSR refresh and auth flows, enforce server-side authorization and test RLS with separate users.
3. **Collaborative core:** group creation, transactional invites/memberships, group courses, resources/storage and realtime messages.
4. **Learning systems:** persistent flashcards/reviews, quiz grading/attempts, task and session persistence.
5. **Academic Intelligence:** private upload, OCR staging and human verification, institution grading rules, persistent GPA/CGPA, goals, analyses and planner conversion.
6. **AI integration:** server-only Gemini provider, retrieval with citations, limits and explicit learning-activity consent.
7. **Quality and deployment:** automated integration/security tests, responsive/accessibility review, migrations against staging and deployment configuration.

## Phase 1 repairs in this change

- Added a forward-only SQL migration. It enables `vector` before vector-backed data is created on a fresh migration path, replaces the group membership insert policy to block self-assigned admin roles, hardens last-admin protection, revokes direct authenticated changes to membership roles, and removes broad profile enumeration.
- Scoped dashboard messages to groups the authenticated user belongs to and filtered to currently visible membership rows.
- Removed placeholder study-hour and flashcard-mastery figures and changed course counts to use the signed-in user's group memberships.
- No migration was applied to any Supabase instance. Existing user/database data was not modified.

## Verification and outstanding work

Phase 1 source checks should run locally using the repository scripts; their actual results are reported in the Codex task response. SQL changes still require review and execution against a disposable Supabase project with PostgreSQL/Supabase roles before production. No claim is made that auth or backend features are complete.
