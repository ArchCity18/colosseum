import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  AI_CREDIT_LIMITS,
  formatCreditsLine,
  formatReset,
  parseAiCreditsStatus,
} from "./ai-credits";
import { planBatchWithinQuota } from "./pdf-batch";

const resetsAt = "2026-12-24T04:00:00.000Z";
const now = new Date("2026-12-24T03:37:00.000Z");

test("PDF quota is 12/hour; assistant and transcript unchanged", () => {
  assert.deepEqual(AI_CREDIT_LIMITS, { assistant: 40, textbook_pdf: 12, transcript_extract: 8 });
});

test("peek row parses; malformed rows are rejected, never guessed", () => {
  assert.deepEqual(
    parseAiCreditsStatus({ feature: "textbook_pdf", credit_limit: 12, used: 3, remaining: 9, resets_at: resetsAt }),
    { feature: "textbook_pdf", limit: 12, used: 3, remaining: 9, resetsAt },
  );
  // API JSON shape (camelCase) also parses.
  assert.equal(parseAiCreditsStatus({ feature: "assistant", limit: 40, used: 40, remaining: 0, resetsAt })?.remaining, 0);
  for (const bad of [
    null, "9", {},
    { feature: "other", credit_limit: 12, used: 3, remaining: 9, resets_at: resetsAt },
    { feature: "textbook_pdf", credit_limit: 12, used: 3, remaining: 8, resets_at: resetsAt }, // inconsistent
    { feature: "textbook_pdf", credit_limit: 12, used: -1, remaining: 13, resets_at: resetsAt },
    { feature: "textbook_pdf", credit_limit: 12, used: 3, remaining: 9, resets_at: "soon" },
    { feature: "textbook_pdf", credit_limit: 0, used: 0, remaining: 0, resets_at: resetsAt },
  ]) {
    assert.equal(parseAiCreditsStatus(bad), null, JSON.stringify(bad));
  }
});

test("credits line shows remaining, reset clock and countdown", () => {
  const status = parseAiCreditsStatus({ feature: "textbook_pdf", credit_limit: 12, used: 3, remaining: 9, resets_at: resetsAt })!;
  const line = formatCreditsLine(status, "PDF", now);
  assert.match(line, /^9 of 12 PDF credits left · resets \d{2}:\d{2} · in 23 min$/);
  assert.match(formatReset(resetsAt, new Date("2026-12-24T03:59:30.000Z")), /in 1 min$/);
  assert.match(formatReset(resetsAt, new Date("2026-12-24T04:00:01.000Z")), /· now$/);
});

test("batch plan uses real remaining credits, not an assumed full hour", () => {
  // 4 chapters = 8 credits: fits a fresh 12-credit hour…
  assert.deepEqual(planBatchWithinQuota(4, "textbook"), {
    generateCount: 4, libraryOnlyCount: 0, creditsNeeded: 8, exceedsQuota: false,
  });
  // …but with only 3 credits actually left, just 1 chapter generates now.
  assert.deepEqual(planBatchWithinQuota(4, "textbook", 3), {
    generateCount: 1, libraryOnlyCount: 3, creditsNeeded: 8, exceedsQuota: true,
  });
  assert.deepEqual(planBatchWithinQuota(4, "study-set", 0), {
    generateCount: 0, libraryOnlyCount: 4, creditsNeeded: 4, exceedsQuota: true,
  });
});

test("migration 0017: 12/hour, peek is own-row only and never writes", () => {
  const sql = readFileSync(new URL("../../supabase/migrations/0017_pdf_credits_and_peek.sql", import.meta.url), "utf8");
  assert.match(sql, /when 'textbook_pdf' then 12/);
  assert.doesNotMatch(sql, /when 'textbook_pdf' then 5/);
  assert.match(sql, /when 'assistant' then 40/);
  assert.match(sql, /when 'transcript_extract' then 8/);

  const peek = sql.slice(sql.indexOf("create or replace function public.peek_ai_request"));
  assert.match(peek, /target_user uuid := \(select auth\.uid\(\)\)/);
  assert.match(peek, /where user_id = target_user/);
  assert.doesNotMatch(peek, /\binsert\b|\bupdate\b|\bdelete\b/i, "peek must have no consume side effect");
  assert.match(peek, /revoke all on function public\.peek_ai_request\(text\) from public, anon/);
  assert.match(peek, /grant execute on function public\.peek_ai_request\(text\) to authenticated/);
});

test("public quota copy says 12, nowhere 5", () => {
  for (const file of ["../app/help/page.tsx", "../app/terms/page.tsx", "../app/welcome/page.tsx"]) {
    const copy = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.match(copy, /12 document credits/, file);
    assert.doesNotMatch(copy, /5 (textbook-PDF|document) credits/, file);
  }
});
