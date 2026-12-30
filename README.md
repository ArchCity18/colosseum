# Colosseum

**Live demo:** https://colosseum-mrle.onrender.com

A study platform for university students: turn course PDFs into flashcards and examination-style quizzes (multiple-choice or essay, with marks and marking guides), track academic results with GPA/CGPA analysis from pasted transcripts, and study in groups with shared resources and chat.

**Stack:** Next.js / TypeScript, Supabase (Postgres, Auth, Storage, row-level security), Gemini + Groq AI with fallbacks, Render. CI runs lint, typecheck, tests, and build on every pull request.


Colosseum brings together two connected systems in one student experience:

- **Learning environment:** groups, group courses, shared resources, conversations, study tools and an AI learning assistant.
- **Academic intelligence:** private verified academic records, GPA/CGPA analysis, target projections, diagnosis and improvement plans.

The systems share identity. Academic records remain private. Learning activity can inform recommendations only through a future, explicit opt-in workflow. Group learning courses are stored separately from official academic records.

## Current implementation

This workspace contains a dashboard shell, Supabase clients, database/security migrations, credit-weighted GPA/CGPA projection functions, a Supabase Auth entry flow, signed-in Gemini study tools, and Supabase-backed study groups with live member chat. Group chats support text, feedback posts, links, reactions, and private PDF/image attachments. Personal textbook PDFs are stored in a separate private Supabase Storage bucket with per-user access rules and a 50 MB per-file cap. Course lists, planner items, flashcards, quizzes, and resource-list details use browser storage scoped to the signed-in account, so another account on the same browser does not inherit them. Older unscoped browser data is not auto-migrated, because its owner cannot be proven; save academic results to your account before upgrading if you need to keep them. Academic results can be held in the browser or saved to the user's private Supabase account.

## Application and API map

- `src/app/page.tsx` is the signed-in dashboard. Signed-out visitors land on the public `/welcome` page.
- `src/app/login/page.tsx` contains email sign-in, account creation, password reset, and Google sign-in actions.
- `src/app/settings/page.tsx` includes optional authenticator-app MFA enrollment and removal. Users who enroll are prompted for a one-time code at `/mfa` on subsequent sign-ins; `src/proxy.ts` gates workspace pages and API routes until the Supabase session reaches AAL2.
- `src/app/admin/page.tsx` is a server-verified platform analytics dashboard. Platform roles are private to their account; the aggregate statistics function checks the role itself and returns counts rather than grade or message content. No account receives admin access automatically.
- `src/app/groups/page.tsx` and `src/app/groups/[id]/page.tsx` use Supabase to create/join member groups and run realtime group rooms. Messages and reactions use RLS; group PDF and image files live in the private `colosseum-resources` bucket and are served with short-lived signed URLs.
- `src/proxy.ts` refreshes and checks Supabase Auth claims for application routes, sends signed-out visitors to `/login`, and sends signed-in visitors away from the login page.
- `src/app/auth/callback/route.ts` is the OAuth and email-link callback. It exchanges the one-time PKCE code for a cookie-backed session and uses an allowlisted local destination.
- `src/lib/supabase/client.ts` and `server.ts` create browser and server clients using the public project URL and anon key. The service-role key must never be used in client code.
- `src/app/api/assistant/route.ts` implements `POST /api/assistant`. It checks the Supabase user session, validates a short conversation, and calls Gemini with `store: false`. The Gemini key is read only on the server. Only the text a student sends in the assistant is sent to Google; course files and academic records are not connected to it.
- `src/app/api/study-set/route.ts` implements `POST /api/study-set`. It checks the signed-in user's private PDF path, fetches the stored PDF, temporarily uploads it to Gemini's Files API for processing, requests deletion of that temporary copy, and validates the generated six cards and five-question quiz. The user can review and edit the drafts before saving them in browser storage.
- `src/app/privacy/page.tsx` explains current storage and AI provider data flows, including Google's documented Gemini retention and free-versus-paid data-use distinction. It also explains available deletion controls and how to request account deletion.
- `src/lib/ai-rate-limit.ts` uses a Supabase RPC to enforce per-account hourly usage caps for Gemini endpoints. Apply migration `0012_ai_request_limits.sql` before deploying this code; without it, AI endpoints fail closed rather than bypass the limits.
- `next.config.ts` adds no-sniff, anti-framing, strict referrer, permissions, HSTS, minimal CSP, and no-store response headers.
- `supabase/migrations/0003_private_textbook_storage.sql` creates the private `colosseum-textbooks` bucket with a 50 MiB file limit and policies that let each user list, download, upload, and delete files only in their own UUID folder. Apply this migration to the Supabase project before using PDF storage. The Supabase project's global upload limit must also allow 50 MB.
- `supabase/migrations/0004_live_group_chat.sql` adds shared group creation and invite RPCs, group message attachment metadata, member-only reactions, file type rules, and enables messages/reactions in the Supabase Realtime publication. Apply it before using live group chat.
- `supabase/migrations/0005_platform_admin_analytics.sql` creates the private platform admin role table and a role-checked aggregate analytics RPC. Apply it before opening `/admin`, then grant an `owner` role to an existing Supabase Auth account from the SQL Editor.
- `supabase/migrations/0006_group_creator_admin.sql` ensures every group creator is a group admin, repairs existing creator memberships, and enforces the role for future groups.
- `supabase/migrations/0007_group_creator_admin_upsert.sql` makes group creation compatible with the creator-admin trigger by safely reusing the creator membership.
- `supabase/migrations/0008_schema_audit_fixes.sql` allows group deletion cascades, prevents quiz answer-key reads through the client, and disables message updates until an authorized edit workflow exists.
- `supabase/migrations/0012_ai_request_limits.sql` adds private, atomic hourly usage counters for the assistant (40), textbook PDF generation (5), and transcript extraction (8) per account. Counters are unavailable to direct table access; the signed-in RPC applies the fixed quotas.
- `supabase/migrations/0013_sql_execution_hardening.sql` removes schema object creation from API roles and pins the privileged group RPC search paths to trusted schemas before `pg_temp`.
- `supabase/migrations/0014_review_hardening.sql` adds transactional academic-record saving, invite revocation, 30-day/100-use invite limits, group role management, quiz-explanation privacy, and a correctly ordered admin activity list. Apply it before deploying the matching application code.
- `supabase/migrations/0026_stage2_security_hardening.sql` fixes account deletion after the 0023 dead-table drop, MFA-gates every security-definer group/admin/deletion/refund RPC, resets table grants to least privilege, bans removed members from rejoining, and guards server timestamps. Apply it before deploying the matching code; `bash scripts/db-replay.sh` replays all migrations on a local Supabase stack and runs `supabase/tests/stage2_security_smoke.sql`. See `docs/engineering-hardening-stage2.md`.
- Database reads and writes in application code use Supabase's parameterized query builder or fixed RPC names and typed arguments. Do not add string-built SQL or accept client-provided table, column, or SQL fragments.
- Older groups made before live group rooms were added remain in the browser-only workspace and do not sync into Supabase. Tasks, courses, resource listings, flashcards, quizzes, and manually entered academic results still use browser storage. The Supabase service-role key is not used; normal student requests use the signed-in user's session and database policies.
- `supabase/migrations/` defines the database schema and row-level security policies. Apply and review these against a Supabase project before treating the database workflows as production-ready.

### Google OAuth setup

The Google button starts Supabase Auth’s browser OAuth PKCE flow with a redirect to `/auth/callback`. The callback route exchanges the code and stores the session in Supabase SSR cookies. To make this work, configure the Google Web OAuth client ID and secret under Supabase Auth → Providers → Google; set the Google authorized redirect URI to the callback URL shown by Supabase; then add the local and deployed `/auth/callback` URLs to Supabase Auth’s redirect allow list. The OAuth client secret belongs in the Supabase dashboard, never in `.env.local` or browser code. Until the provider and project values are configured, end-to-end Google sign-in cannot succeed.

Authenticator-app MFA uses Supabase Auth TOTP factors. In Supabase Auth settings, keep TOTP enrollment and verification enabled. Students can enroll from Account settings by scanning the QR code in an authenticator app and confirming a current six-digit code. MFA is optional; after enrollment, the application requires AAL2 before opening the workspace. Supabase promotes the confirming session to AAL2 and other existing sessions may need to sign in again.

The migrations should be reviewed against a real Supabase project before production use. Group invite codes are returned only to the authorized creator, hashed in the database, and redeemed by authenticated RPCs.

## Local setup

1. Install Node.js 20.9 or newer.
2. Run `npm install`.
3. Copy `.env.example` to `.env.local` and add the Supabase project URL and anon key. Add your Gemini API key to `GEMINI_API_KEY` to enable the study assistant. Set `NEXT_PUBLIC_APP_URL` for a custom domain, staging, or preview deployment; leave it unset for the production Render URL. `GEMINI_MODEL` optionally overrides the model for all Gemini features, and `GEMINI_FALLBACK_MODEL` is retried automatically when the primary model is rate-limited or unavailable (both default to Flash-Lite models, which carry the most free-tier quota). If both Gemini models are exhausted, the study assistant can fall back invisibly to Groq's free tier when `GROQ_API_KEY` is set (`GROQ_MODEL` overrides the model). Keep `.env.local` private and out of Git. `SUPABASE_SERVICE_ROLE_KEY` is optional and should stay unset unless a trusted admin workflow needs it.
4. In Supabase Auth settings, allow the local callback URL `http://localhost:3000/auth/callback` (and your deployed `/auth/callback` URL when deploying). Configure email confirmation and recovery templates to preserve the callback `code` parameter.
5. Apply the migrations with the Supabase CLI: `supabase db push`. To set up manually, run the migrations in `supabase/migrations/` in numeric order using the Supabase SQL Editor. In Supabase Storage settings, ensure the global file size limit is at least 50 MB; both PDF and group resource buckets are capped at 50 MiB.
6. To grant the first platform owner after applying migration 0005 and signing in to that account once, run this in Supabase SQL Editor with the account email you control:

```sql
insert into public.platform_admins (user_id, role)
select id, 'owner'
from auth.users
where lower(email) = lower('YOUR_ADMIN_EMAIL')
on conflict (user_id) do update set role = 'owner';
```

Admin role changes are managed through Supabase SQL Editor; there is no public admin sign-up form.
7. Run `npm run dev` and open `http://localhost:3000`.

Colosseum does not host textbooks. Students bring their own PDFs, and the Resources page links a starter library of free, openly licensed material (OpenStax, LibreTexts, Open Textbook Library, MIT OpenCourseWare) plus a sample deck and quiz.

## Checks

Run `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` before merging. GitHub Actions runs the same checks on pushes to `main` and on pull requests. Database authorization still needs integration tests against a disposable Supabase project with at least two student accounts and one non-member; do not test RLS against production data.

Without Supabase credentials, sign-in cannot complete and protected workspace routes redirect to `/login`. Google sign-in also needs the provider setup described above. Gemini features require a valid server-only API key. Chat sends the conversation text; PDF study-set generation sends the selected PDF to Google only after the user requests it. Neither feature reads academic records. Apply suitable usage limits to your Gemini API key in its provider settings before sharing a deployment widely.

## Deploy to Render

Colosseum is a full-stack Next.js application, so deploy it as a **Render Web Service** (Node runtime), not a static site. The root `render.yaml` Blueprint configures the build, start command, Frankfurt region, `/welcome` health check, and automatic deployment from `main`. It prompts for the Supabase URL, Supabase anon key, and optional Gemini key. The service does not need `SUPABASE_SERVICE_ROLE_KEY`.

To create the service, connect `ArchCity18/colosseum` in the Render dashboard and choose **New → Blueprint**, then select the repository and confirm the Blueprint settings. Add the prompted environment values, leave the Gemini key blank if you do not use Gemini features, and deploy. The first successful deploy will show the app's `onrender.com` URL.

Before inviting students, update Supabase **Authentication → URL Configuration**: set the Site URL to `https://colosseum-mrle.onrender.com` and add `https://colosseum-mrle.onrender.com/auth/callback` to Redirect URLs. Keep the existing Google OAuth provider callback URI as the Supabase callback (`https://YOUR-PROJECT.supabase.co/auth/v1/callback`); in Google Auth Platform, add the Render origin under Authorized JavaScript origins, and do not replace the Supabase callback with the app callback. For local development, retain `http://localhost:3000/auth/callback` in Supabase Redirect URLs.

The Blueprint currently selects Render's Free web-service plan, which is intended for testing and hobby use: Render may spin it down after 15 minutes idle, and waking it can take about a minute. Supabase remains the app's persistent database and storage; do not store user uploads on the Render filesystem. See [Render's free-service limits](https://render.com/docs/free).

## Build sequence

1. Foundation and environment configuration.
2. Auth UI and session-aware route protection.
3. Group creation, invitations, membership and role enforcement.
4. Group courses, private storage and resources.
5. Realtime messaging and attachments.
6. Flashcard review scheduling and quizzes.
7. Academic result upload, extraction, user verification, grading rules and target scenarios.
8. AI learning assistant with sourced document retrieval and explicit academic-data consent (the current assistant has neither retrieval nor academic-data access).
9. Study planner, recommendation conversion, accessibility, security review and deployment.

Do not mark a phase complete until its server workflows, UI states and access controls are implemented and verified.

## License

Colosseum is open source under the [MIT License](LICENSE). You may use, copy, modify, and distribute the code, including for commercial purposes, provided the copyright and permission notices are kept. The software is provided "as is", without warranty.
