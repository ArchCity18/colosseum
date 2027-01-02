# Red-team Stage E — sync/memory (preview, do not merge yet)

Base: main `95ff17e` (PR #83 + #84 merged). Findings 14–18 plus the
sync/memory lows (schema pinning, aggregate quota, shared-device
retention). Group ban race / forgeable group fields are Stage F
lows, not Stage E — untouched here.

## Manual order (Archilles)

1. Set `EDDY_APPROVAL_SECRET` on Render (server-only, ≥32 chars,
   e.g. `openssl rand -hex 32`). Without it Eddy proposals cannot
   execute (fail closed); direct study routes are unaffected.
2. Run `supabase/migrations/0033_stage_e_sync_memory_guards.sql`
   in Supabase (after 0032). Safe before merge: the old client
   pushes schema v6, under the new ceiling of 7.
3. Merge this PR, let Render deploy.
4. Smoke: sign in on two devices/browsers; edit during a sync;
   turn self-learning off on one, edit on the stale other, confirm
   it stays off; approve one Eddy proposal of each kind; sign out
   and confirm the next account sees none of the previous data.

## What changed

- **Edit during sync push (14):** per-section edit generations.
  The provider captures generations when a run reads local data;
  sections edited while pushing keep their dirty flag and
  edit-time snapshot baseline, queue a rerun, and the pill does
  not claim "Synced" until the rerun lands.
- **Corrupt value sections (15):** `agentMemory`, `guideState`,
  `assistantHistoryCollapsed`, `assistantStudyMode` now report
  present-but-invalid in the parse report (settings/programme
  already did), so they quarantine like list sections.
  `stampChanges` holds the snapshot value for quarantined value
  sections instead of stamping the collapse fresh. Defence in
  depth: bare `undefined` never beats a set value in merge;
  deliberate clears are explicit `null` with a fresh stamp
  (sync schema v7).
- **Consent/forget resurrection (16):** `agentMemory.consentEpoch`
  advances on every consent toggle and forget (one item or all).
  Merge lets the higher epoch win the whole blob regardless of
  device clocks; migration 0033 also refuses lower-epoch pushes
  server-side (`epoch_conflict`), so direct RPC cannot resurrect
  either. Trade-off: concurrent learning on a lower-epoch device
  is discarded — forget outranks mastery data.
- **Memory poisoning (17):** memory summary moved out of the
  system role into the user turn as framed data. Topics/courses
  must be short label-shaped text (document-derived labels are
  refused if instruction-shaped); corrections must match a
  preference allowlist (≤200 chars) at proposal, at apply, and
  again when the prompt summary is built, so legacy poisoned
  entries stop reaching the model. Provenance gains
  `after-memory`, shown on the approval card and bound in the
  hash/audit like `after-materials`.
- **Server-issued approvals (18):** the agent route HMAC-signs
  hash+kind+owner+expiry with `EDDY_APPROVAL_SECRET`. The claim
  route verifies before any DB claim (forged hashes cannot be
  burned); spend routes verify the signed header (kind, owner,
  expiry) before claim/charge. Kill-switch behaviour unchanged.
  Residual: spend body parameters are not re-bound server-side;
  the browser verifies the card hash, and the owner can spend
  their own credits directly anyway.
- **Schema pinning / aggregate (low):** 0033 caps schema version
  at 7 (payload version must not exceed the claimed version),
  caps one account's sections at 64 MiB total, and shape-guards
  value sections server-side. Future schema bumps must raise the
  ceiling in the same migration.
- **Shared-device retention (low):** sign-out and account switch
  remove the previous account's workspace copy, recovery copies,
  sync snapshot (memory/settings values) and offline documents.
  Sign-out flushes first and asks explicitly if unsynced changes
  would be lost. Account deletion also clears the sync snapshot.
  Removal never marks an intentional clear, so the next sign-in
  re-pulls the account copy instead of tombstoning it.

## Bloat

No new dependencies. ~+1,100 LOC including tests (244), migration
(215) and this doc; production code ≈ +650/−70. Client bundle:
only the approval-header string builder and card copy are new
client code; signing is server-only (`node:crypto`).

## Verification

- `npm test`: 461/461 (7 new Stage E tests).
- `npm run eval:agent`: 51/51. `npm run lint`, `tsc --noEmit`,
  `npm run build`: clean.
- CI status: not readable through the GitHub connector here;
  check the PR checks tab. No screenshot: UI delta is one
  provenance line on the approval card plus a sign-out confirm;
  rendered approval-card tests pass.
- Not live-proven: two-device epoch behaviour, 0033 on production
  Supabase, signed approval execution with the real secret.
