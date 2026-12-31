# Colosseum Engineering Hardening — Stage 4: Offline Sync Safety

Date: 30 December 2026. Base: main `6208fd4` (PR #59, Stage 3).
Branch: `colosseum-hardening-stage4-sync`. Preview only; merge on
Archilles' tap after the SQL order below.

Fixes Stage 1 findings P1-5 (corrupt local workspace tombstones the
account copy), P2-11 (clock-skew permanence, tombstones never GC'd,
section ceiling silent), the Stage 2 residual (`workspace_sections`
direct update bypassing CAS), and the caps-propagate-as-deletions
honesty item. Architecture preserved: one JSONB row per user per
section, revision CAS via `push_workspace_section`, union-by-id
merge, per-item LWW, tombstones, schema versioning.

**Migration numbering:** Stage 3 earmarked 0027 for durable API
idempotency keys. This stage takes **0027** (next actually applied);
durable idempotency is renumbered **0028** (Stage 3 doc updated).

## 1. Corrupt local workspace can no longer wipe the account (P1-5)

Three independent lines of defence, any one of which stops the wipe:

- **Quarantine on read** (`local-workspace.ts`): unparseable JSON, a
  non-object copy, wrong-shape sections, or validation-dropped items
  are detected via `parseWorkspaceDataWithReport`; the exact raw
  bytes are quarantined per account (truncated only if storage quota
  forces it, and labelled), active corruption is recorded, and the
  sync provider holds the affected sections (status
  `recovery-needed`) instead of pushing the collapsed copy. A clean
  restore write deactivates corruption; quarantined bytes stay
  exportable in Settings until discarded. A rolling backup slot
  also keeps the last good bytes before any write that suddenly
  halves the workspace.
- **Mass-deletion guard** (`workspace-sync.ts`): `stampChanges`
  refuses to mint tombstones when a section loses ≥ half its items
  and ≥ 10 items in one step, and holds a corrupt reset of
  academic settings to the untouched default. Union merge with the
  account copy then restores instead of deleting. The only ways
  past it are the explicit delete-workspace action (short-lived
  per-account intent marker) and confirming the deletion in
  Settings. Ordinary deletions stamp incrementally and are
  unaffected; small workspaces (< 10 items/section) are exempt.
- **Provider quarantine**: guarded/corrupt sections are never pushed,
  keep their pre-collapse snapshot baseline, stay dirty across
  reloads, and restore automatically by union merge when an account
  row exists. With no account row they wait for the student's
  Settings decision: restore, download recovery copy, or confirm
  deletion everywhere.

## 2. Bounded clock skew (P2-11)

Choice: **bounded LWW with server correction** (hybrid-logical-clock
lite), not per-item server timestamps — the section/CAS architecture
has no per-item server clock to order by, and inventing one would
break offline merge symmetry.

- Stamps > 5 minutes (`MAX_CLOCK_SKEW_MS`) ahead of now clamp to
  now+skew for comparison and are rewritten clamped in merged
  output; migration 0027 also clamps meta/tombstone/value stamps
  server-side on push and drops unparseable stamps. From first
  contact with the server or a sane device, a fast clock wins for
  at most the skew window, never forever.
- The provider stamps with a server-corrected monotonic clock:
  offset learned exactly from the push RPC's new `server_time`
  (0027), or pre-migration as a lower bound from section
  `updated_at` ahead of the device clock. A poisoned last stamp far
  in the future is abandoned rather than pinning the clock.
- Merge stays symmetric/deterministic: same pair + same corrected
  now, either order, byte-identical result; exact ties break on
  canonical JSON (unchanged).

## 3. Tombstone GC with a safe horizon

Tombstones older than **180 days** (`TOMBSTONE_RETENTION_MS`) are
pruned during merge, on both sides before union, so pruning sticks.
Rationale: 180 days is far beyond a semester break or a phone left
in a drawer over holidays, while bounding tombstone growth well
under the section ceiling. Accepted trade-off, stated in Settings
copy: a device offline longer than the horizon that still holds a
deleted item can resurrect it on return. Future tombstones clamp
first, so a fast clock cannot make a fresh tombstone look old.

## 4. RPC-only writes: CAS bypass closed (Stage 2 residual)

Migration **0027** (`0027_stage4_sync_safety.sql`):

- `push_workspace_section` (5-arg) becomes SECURITY DEFINER with
  explicit `auth.uid()` scoping on every statement and an
  `mfa_satisfied()` check (Stage 2 definer pattern; the restrictive
  RLS policy no longer covers the write path). 4-arg legacy form
  delegates, so old clients keep working with the same gates.
- Direct insert/update/delete on `workspace_sections` revoked from
  authenticated; write policies dropped. Select stays (pull,
  realtime, export) under own-row RLS + restrictive MFA.
- Stamp clamping + invalid-stamp dropping, `server_time` in every
  return, schema-version ceiling ≤ 100, device_id length bound.
- Pre-migration, the Stage 4 client degrades honestly: client-side
  clamp, `updated_at` offset learning, no `server_time` expected.
  Post-migration, pre-Stage-4 clients are unaffected (they already
  write only via the RPC). Account deletion (definer RPC + cascade)
  and export (select) are unaffected.

## 5. Account switching, interrupted sync, queue durability

- Persisted sync state (dirty queue, revisions, snapshot hashes,
  quarantine, clock correction) moved to the pure layer
  (`sanitizePersistedSyncState`): corrupt queue state degrades to
  re-baseline + union merge (can upload, never delete); the queue
  is one per-account JSON value written before any push, so crash/
  reload mid-sync resumes exactly; a lost push response re-merges
  to a no-op. Queue-persist failure (storage full) now surfaces in
  the pill/Settings instead of silently risking offline edits.
- Account switch resets every in-memory sync field before loading
  the new account's state; storage events are filtered to the
  signed-in account's exact workspace key; mid-sync account checks
  run before merge-write and before every push; sign-out clears
  timers, issue, sizes and last-synced. Workspace, quarantine,
  backup and sync-state keys are all per-account.

## 6. Section size + caps honesty

- `sectionSizeReport` (warn ≥ 75%, critical ≥ 90%, over > 8 MiB)
  computed on every sync; the pill shows "nearly full" with the
  section and size, Settings lists the largest sections, and an
  over-limit section reports its exact size and that it is
  device-only until large items are removed. Other sections keep
  syncing.
- Settings states the caps plainly: newest 50 chats, 500 document
  details, 500 confidence entries, 200 agent-audit entries, applied
  on every device (trimmed items are removed everywhere), plus the
  180-day deletion memory. Cap constants now live beside the parse
  that enforces them (`MAX_DOCUMENT_META_ITEMS` etc.).

## 7. Recovery/export path

Settings → Sync health: restore from account (forced full
pull-merge), download recovery copy (JSON envelope around the exact
quarantined/backup bytes, labelled with reason and truncation),
confirm deletion everywhere, or discard the recovery copy.
Recovery copies are local-only, per-account, never synced, and
cleared by explicit workspace/account deletion.

## Exact run order before merge

1. In the Supabase SQL editor, run the whole of
   `supabase/migrations/0027_stage4_sync_safety.sql` once
   (idempotent if re-run; requires 0026 already applied). Confirm
   no error.
2. Smoke in the app: sign in, make a small edit (rate a card), see
   the pill reach Synced; open Settings and check the Sync health
   card. If MFA-enrolled, confirm the aal2 session still syncs.
3. Then merge the PR (Render auto-deploys). Merging before step 1
   is safe — the client degrades honestly pre-migration — but the
   CAS bypass and server clamp only close once 0027 runs, so SQL
   first is still the required order.

## Verification

- New `src/lib/sync-safety.test.ts` (added to the `npm test` list):
  mass-deletion guard + restore, settings-reset guard, clock-skew
  clamp/resurrection, hybrid clock, tombstone GC horizon both
  sides, concurrent-edit convergence/idempotence, size report,
  corrupt-queue sanitising, account-switch isolation with corrupt
  neighbour, corrupt-fixture quarantine/export/restore, parse
  report, interrupted-sync resume, 0027 + provider source pins.
- SQL smoke: `supabase/tests/stage4_sync_smoke.sql` (CAS, clamp,
  direct-write denial, cross-account, MFA aal1 denial/aal2 success,
  legacy form), wired into `scripts/db-replay.sh`. Executed in
  authoring on a WASM Postgres (PGlite) replay with stubbed
  auth/storage schemas: migrations 0001–0027 replay clean, 0027
  idempotent on a second run, Stage 2 + Stage 4 smoke suites pass
  (rollback-clean). WASM caveats: pgcrypto/vector extension lines
  neutralised and `digest`/`gen_random_bytes`/`embedding` stubbed,
  as in Stage 2. **Not executed against a real Supabase stack or
  production** — first real run is Archilles' SQL-editor step above
  (or `bash scripts/db-replay.sh` with Supabase CLI + Docker).
- Full local gates and CI state are reported on the PR; CI green is
  only claimed from check runs on the PR head.

## Remaining risks / not in this stage

- Real-device proof still owed: airplane-mode offline edits,
  PC↔phone sync, corrupt-copy recovery on a real phone, and the
  Settings recovery flow signed in. Tests simulate two devices;
  they do not prove the live app.
- A section quarantined with no account row needs the student's
  Settings decision; until then it stays device-only (by design).
- Tombstone resurrection after >180 days offline (documented
  trade-off above). Mass guard exempts sections under 10 items.
- Offline PDF blob store still loads blobs to list/store/clear
  (Stage 1 P2-14, document stage). Stages 5–7 and durable
  idempotency (now 0028) untouched.
