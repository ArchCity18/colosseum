import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  AI_CREDIT_LIMITS,
  AI_LIMIT_CODES,
  accountCreditLimitBody,
  formatCreditsLine,
  formatReset,
  isProviderRateLimit,
  parseAiCreditsStatus,
  providerRateLimitBody,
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

/* Audit 2026-12-29: P1-1/2/4/6 homepage, FAQ, terms, assistant warning;
   P0-2 account-vs-provider limit distinction. */


const readSource = (file: string) =>
  readFileSync(new URL(file, import.meta.url), "utf8");
const flat = (copy: string) => copy.replace(/\s+/g, " ");

test("account and provider limits have distinct codes and copy", () => {
  const account = accountCreditLimitBody("study-assistant credits");
  assert.equal(account.code, "account_credit_limit");
  assert.match(account.error, /used your study-assistant credits for this hour/);
  assert.match(account.error, /reset at the top of the next hour/);

  const provider = providerRateLimitBody("Your credit for this attempt was refunded.");
  assert.equal(provider.code, "provider_rate_limit");
  assert.match(provider.error, /shared AI provider has hit its limit/);
  assert.match(provider.error, /not your credits running out/);
  assert.match(provider.error, /try again later/);
  assert.match(provider.error, /refunded/);
  assert.notEqual(account.code, provider.code);
  assert.equal(AI_LIMIT_CODES.account, account.code);
  assert.equal(AI_LIMIT_CODES.provider, provider.code);
});

test("provider rate-limit detection: 429 and quota wording only", () => {
  assert.equal(isProviderRateLimit(Object.assign(new Error("x"), { status: 429 })), true);
  assert.equal(isProviderRateLimit(new Error("Quota exceeded for this model")), true);
  assert.equal(isProviderRateLimit(new Error("rate limit reached")), true);
  assert.equal(isProviderRateLimit(Object.assign(new Error("busy"), { status: 503 })), false);
  assert.equal(isProviderRateLimit(new Error("down")), false);
  assert.equal(isProviderRateLimit(null), false);
  assert.equal(isProviderRateLimit("429"), false);
});

test("public copy: 40 assistant credits with costs, 12 document, 8 transcript (welcome/help/terms)", () => {
  const welcome = flat(readSource("../app/welcome/page.tsx"));
  const help = flat(readSource("../app/help/page.tsx"));
  const terms = flat(readSource("../app/terms/page.tsx"));

  // Homepage FAQ: credits, never "40 assistant questions" (P1-2).
  assert.match(welcome, /40 assistant credits per hour \(1 per question, 3 per AI Council question, 2 per Eddy run\), 12 document credits, and 8 transcript extractions per hour/);
  assert.doesNotMatch(welcome, /40 assistant questions/);

  for (const [name, copy] of [["help", help], ["terms", terms]] as const) {
    assert.match(copy, /40 study-assistant credits/, name);
    assert.match(copy, /12 document credits/, name);
    assert.match(copy, /8 transcript extractions per hour/, name);
    assert.doesNotMatch(copy, /40 assistant questions/, name);
    // Shared provider ceiling is disclosed as distinct from own credits.
    assert.match(copy, /shared AI provider has its own limit/, name);
    assert.match(copy, /not your credits/, name);
  }
  assert.match(help, /assistant question uses 1 credit/);
  assert.match(help, /uses 3 credits; an Eddy run uses 2 credits/);
  assert.match(terms, /1 per question, 3 per AI Council question, 2 per Eddy run/);
  assert.match(welcome, /shared AI provider limit can still pause generation even when you have credits left/);
});

test("terms date is the build date, December 30, 2026 (P1-4)", () => {
  const terms = readSource("../app/terms/page.tsx");
  assert.match(terms, /Last updated December 30, 2026\./);
  assert.doesNotMatch(terms, /Last updated December 21, 2026/);
});

test("homepage features discover Eddy, photo, Textbook, documents, offline, calibration (P1-1)", () => {
  const welcome = flat(readSource("../app/welcome/page.tsx"));
  for (const phrase of [
    /Meet Eddy, your exam-prep agent/,
    /waits for your approval at the exact stated cost/,
    /Photo questions/,
    /photo itself is never sent to Groq or Qwen/,
    /Textbook Mode/,
    /pause-and-recall checkpoints/,
    /PDF, PowerPoint & Excel documents/,
    /Offline, then synced/,
    /Spaced repetition \+ confidence calibration/,
    /AI study assistant & Council/,
    /Shared study rooms/,
    /Academic Intelligence/,
    /Private by design/,
  ]) {
    assert.match(welcome, phrase);
  }
  // No inflated proof claims on the front door.
  assert.doesNotMatch(welcome, /\b\d+(\.\d+)?[kK]\+? (students|users)\b/);
  assert.doesNotMatch(welcome, /guarantee[sd]? (better|higher) grades/i);
});

test("assistant warning is prominent above the composer and states the fallback (P1-6)", () => {
  const assistant = readSource("../components/study-assistant.tsx");
  const warningAt = assistant.indexOf("assistant-privacy-warning");
  const composerAt = assistant.indexOf('className="assistant-composer"');
  assert.ok(warningAt > -1 && composerAt > -1 && warningAt < composerAt,
    "warning must render before (above) the composer");
  const warning = flat(assistant.slice(warningAt, composerAt));
  assert.match(warning, /role="note"/);
  assert.match(warning, /Don’t type grades or sensitive personal information here/);
  assert.match(warning, /Typed conversation goes to Gemini and, if Gemini is unavailable, may go to Groq as a fallback/);
  assert.match(warning, /with AI Council on, it also goes to Groq-hosted models/);
  assert.match(warning, /Documents and attached photos are different: they stay Gemini-only/);
  assert.match(warning, /photo markdown reaches Council models only with your ticked consent/);
  // The longer privacy paragraph below also states the council-off fallback.
  assert.match(flat(assistant), /if Gemini is unavailable, the same typed conversation may instead be sent to Groq as a fallback/);
  const css = readSource("../app/study-ui.css");
  assert.match(css, /\.assistant-privacy-warning \{/);
  assert.match(css, /background: var\(--gold-soft\)/);
});

test("every AI route returns account vs provider codes with accurate charge notes (P0-2)", () => {
  const routes: Record<string, { account: RegExp; provider: RegExp }> = {
    "../app/api/assistant/route.ts": {
      account: /accountCreditLimitBody\("study-assistant credits"\)/,
      provider: /providerRateLimitBody\("The 1 assistant credit for this attempt was used\."\)/,
    },
    "../app/api/assistant/photo/route.ts": {
      account: /accountCreditLimitBody\("study-assistant credits"\)/,
      provider: /Your credit for this attempt was refunded/,
    },
    "../app/api/agent/route.ts": {
      account: /accountCreditLimitBody\("study-assistant credits"\)/,
      provider: /runAgentHarness/, // provider copy surfaces from the harness, pinned below
    },
    "../app/api/study-set/route.ts": {
      account: /accountCreditLimitBody\("document credits"\)/,
      provider: /providerRateLimitBody\("The 1 document credit for this attempt was used\."\)/,
    },
    "../app/api/textbook/route.ts": {
      account: /accountCreditLimitBody\("document credits"\)/,
      provider: /refunded down to the 1-credit gate, so 1 document credit stands/,
    },
    "../app/api/academic-extract/route.ts": {
      account: /accountCreditLimitBody\("transcript extractions"\)/,
      provider: /providerRateLimitBody\("The 1 transcript extraction for this attempt was used\."\)/,
    },
  };
  for (const [file, pins] of Object.entries(routes)) {
    const source = readSource(file);
    assert.match(source, pins.account, `${file} account code`);
    assert.match(source, pins.provider, `${file} provider copy`);
    assert.doesNotMatch(source, /temporary usage limit/, `${file} old vague copy`);
    assert.doesNotMatch(source, /reached the .* hourly limit/, `${file} old vague copy`);
  }
  // Council + photo gate notes, and Eddy harness provider surface.
  assert.match(readSource("../app/api/assistant/route.ts"),
    /council was refunded down to the 1-credit gate, so 1 assistant credit stands/);
  assert.match(readSource("../app/api/assistant/photo/route.ts"),
    /1 assistant credit for this attempt stands/);
  const agent = readSource("./agent.ts");
  assert.match(agent, /isProviderRateLimit\(error\)/);
  assert.match(agent, /failed\.code = AI_LIMIT_CODES\.provider/);
  assert.match(agent, /base charge is refunded/);
  assert.match(agent, /base run charge stands because read-only checks already ran/);
});
