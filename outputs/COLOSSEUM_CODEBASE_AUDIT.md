# Colosseum architecture and codebase audit

Audit date: 9 December 2026
Repository: current `main` checkout
Scope: route and component architecture, auth/session handling, API routes, storage flows, database schema/RLS, product completeness, and deployment readiness. This is a source review; the production Supabase schema and Vercel environment were not queried as part of this audit.

## Summary

Colosseum has a clear product direction and a working foundation: email and Google auth, MFA, a private academic workspace, a server-side Gemini assistant, PDF-to-study-set generation, and Supabase-backed study groups with chat and attachments. The current application is still a mixed prototype: the group system and auth are account-backed, while most daily learning tools and academic results are saved only in the current browser.

The highest-priority findings were in group deletion and database access. A PostgreSQL trigger prevented a group from being deleted because it also blocked the FK cascade that removes the final admin membership. The `questions` table also exposed `answer_key` to any authenticated user allowed to read a shared quiz. Both are addressed by the new forward migration 0008. Group chat also loaded the oldest 100 messages rather than the latest 100; that query is corrected in the current source.

## What is in the repository

### App structure

- `src/app/` contains App Router pages for welcome, login, overview, groups, courses, resources, flashcards, quizzes, assistant, academic intelligence, planner, settings, help, MFA, and admin.
- `src/components/app-shell.tsx` supplies the shared authenticated shell, sidebar, page search, profile menu, theme toggle, and admin navigation.
- `src/components/workspace-section.tsx` implements several separate features in one large client component. It owns browser-local tasks, courses, resources, flashcards, quizzes, and academic entries; splitting those feature components would make future changes safer.
- Academic Intelligence now has a dedicated `src/components/academic-intelligence.tsx` module, GPA/CGPA rules in `src/lib/academic.ts`, a server-side `/api/academic-extract` route, and explicit account sync through `/api/academic-records`. Results start browser-local; students can opt in to save or remove private account copies.
- The dashboard now lives in `src/components/dashboard-overview.tsx`, where account-backed metrics and local learning records are labeled by source. Legacy browser-only study groups are shown separately and are not linked to shared group-room routes.
- `src/components/study-groups.tsx` handles the Supabase-backed group list, creation/join flows, live room, reactions, and attachments.
- Global styles are split across `globals.css`, `sections.css`, `brand.css`, `ui-refinement.css`, `welcome.css`, `group-chat.css`, `admin.css`, and `academic-intelligence.css`. Montserrat and a restrained green/sage palette are applied, with tablet/mobile breakpoints for the dashboard and academic workspace.
- A plain-language sequence diagram and walkthrough of group creation, membership, RLS, and chat is in `outputs/COLOSSEUM_STUDY_GROUPS_STRUCTURE.md`.
- Academic Intelligence data flow, privacy boundaries, calculations, and remaining storage work are documented in `outputs/COLOSSEUM_ACADEMIC_INTELLIGENCE_STRUCTURE.md`.

### Authentication and APIs

- Supabase SSR browser and server clients are in `src/lib/supabase/`.
- `src/proxy.ts` refreshes the session, redirects signed-out users, and gates pages/API routes when a user has enrolled in MFA but has not reached AAL2.
- `src/app/auth/callback/route.ts` validates the callback destination and exchanges the PKCE code for a session.
- `src/app/api/assistant/route.ts` authenticates the user, validates conversation size, checks the request origin, and calls Gemini server-side.
- `src/app/api/study-set/route.ts` limits PDF paths to the user’s own folder, verifies PDF bytes and size, uploads temporarily to Gemini, validates generated output, and deletes the temporary Gemini file in `finally`.
- `src/app/api/academic-extract/route.ts` requires an authenticated session, applies same-origin and size checks, parses structured text where possible, and returns a preview for student review. OCR requires the server-side Gemini key.

### Data and persistence

- Supabase migrations define accounts/profiles, groups, group messages, reactions, academic record tables, tasks/sessions, quiz tables, document tables, private textbook PDFs, and the admin analytics function.
- Study-group memberships, messages, invite hashes, and uploaded group attachments are account-backed and protected by RLS.
- Textbook PDFs are stored in a private bucket with per-user folders and a 50 MiB cap.
- Tasks, courses, resource listings, flashcard decks/reviews, quizzes, academic settings, and academic results before the student chooses account sync are browser-local (`localStorage`). Account-synced course results can be loaded on another device; other learning data is not synced yet.

## Findings by priority

### High

1. **Group deletion was blocked by last-admin protection.** The `protect_last_group_admin` trigger raised an error when deleting a group caused its final membership row to cascade-delete. This is confirmed by the SQL error reported during the attempted cleanup. Migration 0008 allows the nested FK cascade while retaining the guard for direct membership deletion. Apply migration 0008 before retrying group cleanup.

2. **Shared quiz answer keys were readable.** The RLS policy on `questions` limited which question rows a user could see, but a row policy cannot hide the `answer_key` column. Migration 0008 revokes table-wide reads and grants only non-answer columns. A future database-backed quiz flow should fetch answers through a trusted grading operation, not a client query.

3. **Message update policy allowed authors to alter attribution.** The initial policy let users update their own row but only required that the updated row belong to a group they could access. That did not preserve `sender_id` or group identity. Since editing is not implemented, migration 0008 revokes message updates until an edit workflow can enforce those invariants.

4. **Most study and academic data is device-local.** `workspace-section.tsx` writes learning tools and academic entries to `localStorage`; uploaded transcript content is sent to Gemini for extraction, but extracted grades are saved only after the student reviews and confirms them. Clearing browser data or changing devices loses locally saved records. The interface keeps this distinction clear and now provides an explicit account-save path. Account sync requires migration 0011; browser-local results remain intact unless the user chooses to sync them.

5. **No self-service account deletion is implemented.** Several records reference `profiles` without `ON DELETE CASCADE` or a cleanup workflow (for example group creators, messages, and invite creators). Deleting an Auth user may be blocked by these references. A complete deletion process needs an explicit policy for groups, chat authorship, and files.

### Medium

6. **Group rooms loaded the oldest messages.** The query sorted ascending and then limited to 100, so a busy group could keep showing only its first 100 messages. The query now fetches the latest 100 in descending order and reverses them for display.

7. **AI endpoints have no per-user usage limit.** Input lengths and timeouts are bounded, but an authenticated user can make repeated Gemini calls. Add server-side per-user quotas/cooldowns and log usage before making the assistant broadly available.

8. **Group file objects do not cascade with group rows.** Database rows cascade when a group is deleted, but Supabase Storage objects are separate. The cleanup SQL checks for files and stops if any remain; remove them through the Storage API before deleting those groups to avoid inaccessible orphaned files.

9. **Admin “Recent groups” is not strictly recent.** The analytics function limits a subquery to eight groups without ordering that subquery before `LIMIT`, so the chosen set is unspecified. Add `ORDER BY created_at DESC` inside the limited subquery in a future analytics migration.

10. **Dashboard metrics are only as complete as their sources.** Study hours read from `study_sessions`, but the current UI has no session creation flow. Flashcard mastery reads from database reviews, while current flashcard reviews are local. Those cards can therefore remain zero/empty even when users are active in browser-only tools.

11. **UI copy had one stale assistant status.** The overview said the assistant was still being set up although `/assistant` is live. That copy is corrected.

12. **Some text and metadata styles are very small and muted.** The styles frequently use 8–10px metadata and pale gray text. Review contrast and small-screen readability before a wider launch; retain Montserrat and the current palette while increasing legibility.

### Product roadmap gaps (not code defects)

- Academic Intelligence supports transcript extraction, editable confirmation, configurable scales, repeat rules, trend charts, and hypothetical simulations. Its account sync is opt-in and does not imply institution verification. Apply migration 0011 before using it.
- Database-backed courses, resources, tasks, flashcards, quizzes, and study sessions are not connected to their UI pages yet.
- The AI assistant currently answers only from text typed into the conversation; it does not retrieve course files or academic records.
- Notifications are an empty-state popover, not a delivered notification system.
- Study-group attachment sharing is available in chat, but the general Resources page stores file details locally rather than uploading the files.
- No automated browser or RLS integration suite is configured. The only custom check script is `check:academic`; no tests were run as part of this source audit.

## Implemented during this audit

- Added `supabase/migrations/0008_schema_audit_fixes.sql` for group-delete cascade handling, answer-key column restrictions, and immutable chat posts until editing is implemented.
- Changed group chat loading to retrieve the latest 100 posts.
- Corrected invalid correct-answer selection when optional quiz choices are left empty.
- Replaced the stale dashboard assistant “being set up” copy.
- Added a dashboard quick-actions strip and a source-aware academic summary that combines Supabase metrics with browser-local results without substituting local-only groups for shared rooms.
- Extracted Academic Intelligence from the large workspace component into a dedicated module with grading settings, term-grouped results, transcript preview/review/confirm, performance charts, future-course simulations, and evidence-linked planner suggestions.
- Added an authenticated `/api/academic-extract` route for structured CSV/text parsing and Gemini-assisted PDF/image/text extraction. Transcript entries require review and confirmation before they are saved in localStorage.
- Added responsive layouts for phone, tablet/iPad, and laptop widths; added authenticated opt-in account save/load/delete for academic results plus forward migration 0011; and documented the academic data flow in `outputs/COLOSSEUM_ACADEMIC_INTELLIGENCE_STRUCTURE.md`.

## Recommended next steps

1. Apply migration 0008 in Supabase and confirm it succeeds before retrying the guarded group cleanup.
2. Confirm Vercel production environment variables and the deployed commit through the Vercel project dashboard; those settings are not inspectable from this checkout.
3. Add per-user Gemini quotas and server-side usage logging.
4. Build account deletion and Storage cleanup as an explicit, verified workflow.
5. Move learning tools and academic records from browser storage to Supabase only after the data model and migration path are settled.
6. Before wider release, add RLS/quiz security checks with separate student/admin accounts, review accessibility contrast and mobile layouts, and verify migrations on a staging Supabase project.
7. Add per-user limits and usage logging for transcript extraction. Account sync for academic course results is now available after migration 0011; other learning data still needs an account-backed migration path.
