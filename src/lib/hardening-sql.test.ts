import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * Guard tests for the Phase 1 hardening migrations (0019, 0021,
 * 0022, 0023). These cannot run the SQL -- there is no database in
 * the test environment -- so they pin the invariants that must not
 * regress when someone edits the migrations later: restrictive (not
 * permissive) MFA policies, unchanged credit limits, all-or-nothing
 * charging with capped refunds, sync downgrade refusal, and a
 * dead-table drop that refuses to destroy data and never cascades.
 * Behavioural proof still needs a disposable Supabase project.
 */

const readMigration = (name: string) =>
  readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), "utf8");

const mfa = readMigration("0019_mfa_aal_enforcement.sql");
const quotas = readMigration("0021_abuse_quotas_atomic_credits.sql");
const syncVersion = readMigration("0022_sync_schema_version.sql");
const deadTables = readMigration("0023_drop_dead_tables.sql");

test("0019: mfa_satisfied is definer, verified-factor + aal2 only", () => {
  assert.match(mfa, /create or replace function public\.mfa_satisfied\(\)/);
  assert.match(mfa, /security definer/);
  assert.match(mfa, /auth\.jwt\(\) ->> 'aal'\) = 'aal2'/);
  assert.match(mfa, /from auth\.mfa_factors/);
  assert.match(mfa, /status = 'verified'/, "unverified factors must not gate anyone");
  assert.match(mfa, /revoke all on function public\.mfa_satisfied\(\) from public, anon/);
  assert.match(mfa, /grant execute on function public\.mfa_satisfied\(\) to authenticated/);
});

test("0019: restrictive policy on every RLS public table + storage.objects, authenticated only", () => {
  assert.match(mfa, /as restrictive for all to authenticated/);
  assert.match(mfa, /using \(\(select public\.mfa_satisfied\(\)\)\)/);
  assert.match(mfa, /with check \(\(select public\.mfa_satisfied\(\)\)\)/);
  assert.match(mfa, /c\.relrowsecurity/, "only RLS-enabled tables get the policy");
  assert.match(mfa, /n\.nspname = 'public'/);
  assert.match(mfa, /n\.nspname = 'storage' and c\.relname = 'objects'/);
  assert.match(mfa, /drop policy if exists/, "idempotent re-runs");
  assert.doesNotMatch(mfa, /to anon/, "anon must be unaffected");
  assert.doesNotMatch(mfa, /to public/, "public role must be unaffected");
  // Lockout/recovery analysis is part of the deliverable, not prose
  // that can be trimmed away.
  assert.match(mfa, /Lockout analysis/);
  assert.match(mfa, /delete from auth\.mfa_factors/);
  assert.match(mfa, /service_role: bypasses RLS/);
});

test("0021: quotas exist with documented caps and race-safe locks", () => {
  assert.match(quotas, /enforce_group_creation_quota/);
  assert.match(quotas, /recent_count >= 10/);
  assert.match(quotas, /interval '24 hours'/);
  assert.match(quotas, /enforce_message_rate_limit/);
  assert.match(quotas, /recent_count >= 30/);
  assert.match(quotas, /interval '60 seconds'/);
  assert.match(quotas, /enforce_storage_quota/);
  assert.match(quotas, /object_count >= 300/);
  assert.match(quotas, /524288000/, "500 MiB per uploader");
  assert.match(quotas, /before insert on storage\.objects/);
  assert.match(quotas, /'colosseum-textbooks'/);
  assert.match(quotas, /'colosseum-resources'/);
  // Every quota counts under a per-user advisory lock.
  assert.equal((quotas.match(/pg_advisory_xact_lock/g) ?? []).length >= 4, true);
});

test("0021: atomic units preserve 40/12/8 limits and charge all-or-nothing", () => {
  assert.match(quotas, /create or replace function public\.consume_ai_request_units\(p_feature text, p_units integer\)/);
  assert.match(quotas, /when 'assistant' then 40/);
  assert.match(quotas, /when 'textbook_pdf' then 12/);
  assert.match(quotas, /when 'transcript_extract' then 8/);
  assert.doesNotMatch(quotas, /when 'textbook_pdf' then 5/, "0017 raised this to 12; do not regress");
  assert.match(
    quotas,
    /coalesce\(current_count, 0\) \+ p_units > limit_count/,
    "refuse unless the full price fits",
  );
  assert.match(quotas, /'allowed', false/);
  assert.match(quotas, /p_units < 1 or p_units > limit_count/);
  assert.match(quotas, /public\.mfa_satisfied\(\)/, "definer RPCs need their own MFA check");
});

test("0021: refunds are capped by reservation, owner, feature and age", () => {
  assert.match(quotas, /create table if not exists public\.ai_credit_reservations/);
  assert.match(quotas, /create or replace function public\.refund_ai_request_units\(/);
  assert.match(quotas, /user_id = target_user/);
  assert.match(quotas, /feature = p_feature/);
  assert.match(quotas, /created_at > now\(\) - interval '2 hours'/);
  assert.match(
    quotas,
    /least\(\s*p_units,\s*reservation\.units - reservation\.refunded_units,\s*coalesce\(window_count, 0\)\s*\)/,
    "refund capped at requested, unrefunded reservation, and window count",
  );
  assert.match(quotas, /greatest\(request_count - refundable, 0\)/, "window count never negative");
  assert.match(quotas, /revoke all on table public\.ai_credit_reservations from public, anon, authenticated/);
});

test("0022: schema_version column, downgrade refusal, legacy RPC kept", () => {
  assert.match(syncVersion, /add column if not exists schema_version integer not null default 1/);
  assert.match(syncVersion, /check \(schema_version >= 1\)/);
  assert.match(syncVersion, /p_schema_version integer/);
  assert.match(syncVersion, /p_schema_version < current_version/);
  assert.match(syncVersion, /'version_conflict', true/);
  assert.match(syncVersion, /schema_version <= p_schema_version/, "CAS update also refuses downgrade");
  assert.match(syncVersion, /protect_workspace_section_version/, "direct writes cannot downgrade either");
  // Old 4-argument clients keep working as version 1.
  assert.match(
    syncVersion,
    /create or replace function public\.push_workspace_section\(\s*p_section text,\s*p_data jsonb,\s*p_expected_revision bigint,\s*p_device_id text\s*\)/,
  );
  assert.match(syncVersion, /p_section, p_data, p_expected_revision, p_device_id, 1/);
});

const DEAD_TABLES = [
  "quiz_answers", "quiz_attempts", "questions", "quizzes",
  "flashcard_reviews", "flashcards", "flashcard_decks",
  "document_chunks", "documents", "study_sessions", "study_tasks",
  "academic_recommendations", "academic_analyses", "academic_goals",
  "ai_usage_records", "resources", "courses",
];

test("0023: drops only the dead list, no cascade, refuses non-empty tables", () => {
  for (const table of DEAD_TABLES) {
    assert.match(deadTables, new RegExp(`drop table if exists public\\.${table};`), table);
  }
  assert.doesNotMatch(
    deadTables,
    /drop table[^;]*cascade/i,
    "unexpected dependents must fail loudly",
  );
  assert.match(deadTables, /Refusing to drop dead tables that still contain data/);
  // Live tables are never dropped.
  for (const live of [
    "profiles", "study_groups", "group_members", "group_invites",
    "messages", "message_reactions", "academic_terms",
    "academic_courses", "academic_institutions", "platform_admins",
    "workspace_sections", "ai_request_windows",
  ]) {
    assert.doesNotMatch(
      deadTables,
      new RegExp(`drop table if exists public\\.${live}\\b`),
      `${live} is live and must be kept`,
    );
  }
});

test("0023 evidence: no src code queries a dead table", () => {
  const srcRoot = join(process.cwd(), "src");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry) && !entry.endsWith(".test.ts")) files.push(path);
    }
  };
  walk(srcRoot);
  assert.ok(files.length > 20, "scan actually covered src/");
  for (const file of files) {
    const code = readFileSync(file, "utf8");
    for (const table of DEAD_TABLES) {
      assert.doesNotMatch(
        code,
        new RegExp(`\\.from\\(\\s*["']${table}["']\\s*\\)`),
        `${file} queries dead table ${table}; 0023 would break it`,
      );
    }
  }
});

test("client wiring: council and textbook charge atomically with refunds", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const rateLimit = read("./ai-rate-limit.ts");
  assert.match(rateLimit, /rpc\("consume_ai_request_units"/);
  assert.match(rateLimit, /rpc\("refund_ai_request_units"/);
  assert.match(rateLimit, /never be returned to the browser/);
  const council = read("./council.ts");
  assert.match(council, /consumeCredits\(COUNCIL_CREDIT_COST\)/);
  assert.match(council, /refundDownTo\(SINGLE_ANSWER_CREDIT_COST\)/);
  const textbook = read("../app/api/textbook/route.ts");
  assert.match(textbook, /consumeAiRequestUnits\(supabase, "textbook_pdf", TEXTBOOK_CREDIT_COST\)/);
  assert.match(textbook, /refundDownToGate/);
  // Reservation ids stay server-side.
  const assistant = read("../app/api/assistant/route.ts");
  assert.doesNotMatch(assistant, /reservationId[^)]*NextResponse|NextResponse[^;]*reservationId/);
});
