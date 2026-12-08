# How Colosseum study groups work

Study groups are the first part of Colosseum that is shared across accounts. The group list, memberships, invite codes, chat, reactions, and chat attachments use Supabase. Old groups made before this shared flow were saved in browser storage and are separate from these account-backed groups.

## The flow

```mermaid
flowchart LR
  A[Signed-in student] --> B[/groups]
  B --> C[Read this user's group_members rows]
  C --> D[Show groups allowed by RLS]
  B --> E[Create group RPC]
  E --> F[study_groups row]
  F --> G[Creator membership: admin]
  E --> H[Hashed invite code]
  H --> I[Creator shares one-time display code]
  J[Classmate enters code] --> K[Join group RPC]
  K --> L[Validate expiry and usage limit]
  L --> M[Membership: student]
  D --> N[/groups/{id} room]
  M --> N
  N --> O[Member-only messages, files, reactions]
  O --> P[Supabase Realtime updates]
```

## What each part does

1. **Group list — `src/app/groups/page.tsx` and `src/components/study-groups.tsx`.** The page checks the current Supabase session, asks for only membership rows belonging to that user, then reads each related group. Row Level Security also limits what the database returns. A successful empty response means the account has no shared-group memberships; a query or policy error is shown separately and has a retry button.

2. **Create — `create_study_group` in `0004_live_group_chat.sql`, updated in `0007_group_creator_admin_upsert.sql`.** The RPC creates the group, ensures the person who created it has the `admin` role, creates a random invite token, stores only its hash, and returns the raw code once. Migration `0006_group_creator_admin.sql` also repairs older group creator memberships.

3. **Join — `join_study_group` in `0004_live_group_chat.sql`.** The RPC hashes the entered code, locks the matching invite while it checks expiry and use count, then inserts the signed-in student as a member. The raw invite code is never stored in the database.

4. **Room — `src/app/groups/[id]/page.tsx` and `StudyGroupRoom`.** The page loads the group only if the current account is a member. Members can read and send messages, add reactions, and share allowed PDFs/images. File objects live in the private `colosseum-resources` bucket; the database stores the attachment path and details.

5. **Access rules — `supabase/migrations/0001_initial_schema.sql`, `0002_phase1_security_and_extensions.sql`, and `0004_live_group_chat.sql`.** RLS policies check membership for groups, messages, and files. Migrations `0009_group_read_grants.sql` and `0010_group_chat_read_grants.sql` add the minimum table privileges needed for browser reads/inserts; RLS still restricts rows to group members. Server/database RPCs handle role changes and invite redemption; the browser cannot grant itself membership-admin roles.

6. **Live updates — `messages` and `message_reactions` in the Supabase Realtime publication.** The room subscribes to changes for its group, then refreshes the latest messages and reactions.

## If the group list still fails

The pages now separate session errors, missing migrations/columns, relation-cache problems, permission failures, hidden group records, and network failures. Error `42501` means the database denied a table operation; apply `0009_group_read_grants.sql` for the group list and `0010_group_chat_read_grants.sql` for chat reads, then RLS still limits data to group members. Use the error code shown in parentheses when reporting a failure. A blank list without an error is a successful query that found no memberships for the signed-in account; it does not mean the platform has no groups.

The web build and Supabase database are deployed separately. Pushing code to GitHub does not apply SQL migrations. Apply new migrations in numeric order to the same Supabase project whose URL is configured in Vercel. Existing local-only groups are not automatically copied into the shared group tables.

## Current implementation boundary

The active `/groups` routes use the Supabase-backed `StudyGroups` component. `workspace-section.tsx` still contains an older browser-only groups implementation that is not wired to the active routes; it should be removed in a later cleanup to keep one obvious group implementation.
