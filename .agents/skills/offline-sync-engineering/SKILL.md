---
name: offline-sync-engineering
description: Local-first offline mode, cross-device sync, conflict resolution, tombstones, revisions, clock skew and recovery for Colosseum. Use for sync/offline changes.
---

# Offline Sync Engineering — Colosseum

## Ground truth
- `workspace_sections`: one JSONB row per user per section, RLS own-row, revision CAS push, realtime + pull on login/focus/visibility/online/60s, debounced push, offline dirty queue, conflict re-merge.
- Merge: union by item id, per-item last-writer-wins by edit stamp, tombstones (deletions sync, newer edit resurrects), settings LWW, deterministic convergence. First login uploads local; empty server never overwrites richer local or vice versa.
- Offline PWA: service worker versioned caches, pinned + recent PDFs in per-account IndexedDB (pin 50 MB, recent 25 MB/max 5, 200 MB budget), cleared on sign-out/account switch. Never cache /api, auth, credits, signed URLs, dashboard.
- Sync schema versioning: newer sections read-only on old clients with an update-required state.
- Stage 4 safety: corrupt/collapsed local copies are quarantined (exact bytes, exportable in Settings) and mass-shrink mints no tombstones; bounded LWW (5-min clamp, server-corrected monotonic stamps, 0027 server clamp + server_time); tombstones GC'd past 180 days; writes RPC-only (0027 definer push, direct insert/update/delete revoked); section sizes warn at 75%/90% of 8 MiB in pill + Settings.

## Rules
1. Offline edits are never silently lost: dirty queue survives reload, sign-out flushes with a bounded wait, failures surface as honest sync states.
2. Clock skew: bounded LWW only -- clamp future stamps to now+5min, stamp server-corrected/monotonic, never let a fast clock win past the skew window; merges converge regardless of device clocks.
3. Account switching isolation is absolute: per-account storage keys, caches cleared, no cross-account reads even transiently.
4. Caps propagate as deletions (50 chats, 500 documentMeta/confidence, 200 audit, 8 MiB sections) — ceilings are stated in Settings before they bite; tombstones prune only past the 180-day horizon, with quarantine/export as the recovery story.
5. Interrupted sync must be resumable and idempotent: CAS conflicts re-merge and retry bounded times, then report, never force-overwrite.
6. Private data never enters shared caches; offline copies are per-device and per-account; document bytes stay server-side, markdown syncs.
7. Test two-device simulations: create/rate/delete offline, concurrent conflict, account switch, downgrade client.

## Verify
`workspace-sync.test.ts` + `offline.test.ts`; real-device airplane-mode and PC-to-phone proof remain Archilles' live tests — name them unproven until reported.
