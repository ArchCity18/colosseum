---
name: database-engineering
description: PostgreSQL architecture, migrations, transactions, indexing, concurrency and data integrity for Colosseum. Use for schema or query work.
---

# Database Engineering — Colosseum

## Ground truth
- Supabase Postgres; schema evolves only through numbered migrations in `supabase/migrations/`, applied manually in order. Next number after 0029 (durable idempotency, api_idempotency_keys).
- Key structures: `workspace_sections` (one JSONB row per user per section, revision CAS via `push_workspace_section`, schema_version downgrade refusal), academic records, groups/members/invites/messages, ai request counters, storage bucket.
- Sync section cap 8 MiB; payload shape changes bump sync schema version so old clients go read-only instead of overwriting.

## Rules
1. Migrations are idempotent where feasible, guarded, and degrade honestly pre-migration: new code must not crash on the old schema during the window before Archilles runs SQL.
2. Concurrency: compare-and-swap on revision, atomic credit consume/refund in one function, unique constraints over check-then-insert, last-admin protection in triggers.
3. Transactions wrap multi-row invariants (group creation + admin membership, deletion transfer + cascade).
4. Index foreign keys and hot filters (user_id, group_id, created_at); check query plans before adding indexes speculatively.
5. Data integrity in the database: check constraints for section names, sizes, enum-like text; foreign keys with deliberate delete behaviour.
6. JSONB sections are a deliberate trade-off for sync; do not quietly move relational data into them, and watch section-size ceilings for power users.
7. Tombstones and revision metadata are data, not garbage — prune only with a recovery story.
8. Never edit an applied migration; write the next one. Document manual steps and rollback/lockout recovery in the migration header.

## Verify
`hardening-sql.test.ts` pins invariants; state plainly when SQL has not run against a real database.
