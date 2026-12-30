/**
 * Hourly AI credit quotas and the "credits remaining" status shape.
 *
 * The database is the authority (migration 0017): consume_ai_request enforces
 * these limits and peek_ai_request reports the signed-in user's own usage
 * without consuming. These constants mirror the SQL for copy and planning;
 * the indicator always shows the server-reported numbers, never these.
 */

export type AiFeature = "assistant" | "textbook_pdf" | "transcript_extract";

export const AI_CREDIT_LIMITS: Record<AiFeature, number> = {
  assistant: 40,
  textbook_pdf: 12,
  transcript_extract: 8,
};

export const PDF_CREDITS_PER_HOUR = AI_CREDIT_LIMITS.textbook_pdf;

/**
 * Two different ceilings can stop an AI request, and they must never
 * read the same (audit 2026-12-29, P0-2):
 *
 * - account: this student's own hourly credits are used up. The
 *   credits indicator already shows this, and credits reset at the
 *   top of the next hour (the SQL window is the clock hour).
 * - provider: Colosseum's shared AI provider quota is exhausted.
 *   The student may still have credits left — the indicator would
 *   say "available" while generation fails — so the message says
 *   plainly that it is not their credits and to try again later.
 *
 * Every AI route returns one of these codes in its JSON body so the
 * two states stay distinguishable in clients, logs and tests. The
 * charge/refund sentence is supplied per route because it differs:
 * Eddy and photo vision refund, textbook/council refund down to a
 * 1-credit gate, and single assistant/study-set/transcript attempts
 * keep the credit they consumed. Never claim "no charge" from here.
 */
export const AI_LIMIT_CODES = {
  account: "account_credit_limit",
  provider: "provider_rate_limit",
} as const;

export type AiLimitCode = (typeof AI_LIMIT_CODES)[keyof typeof AI_LIMIT_CODES];

/** `label` is the full noun phrase, e.g. "study-assistant credits". */
export function accountCreditLimitBody(label: string): { code: AiLimitCode; error: string } {
  return {
    code: AI_LIMIT_CODES.account,
    error: `You’ve used your ${label} for this hour. Your credits reset at the top of the next hour — try again then.`,
  };
}

/** `chargeNote` states exactly what this route charged or refunded. */
export function providerRateLimitBody(chargeNote: string): { code: AiLimitCode; error: string } {
  return {
    code: AI_LIMIT_CODES.provider,
    error: `Colosseum’s shared AI provider has hit its limit — this is not your credits running out. Please try again later. ${chargeNote}`,
  };
}

/** True when a provider error is a rate-limit/quota refusal (HTTP 429). */
export function isProviderRateLimit(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = "status" in error && typeof error.status === "number" ? error.status : null;
  if (status === 429) return true;
  const message = error instanceof Error ? error.message : "";
  return /rate.?limit|quota|too many requests/i.test(message);
}

export type AiCreditsStatus = {
  feature: AiFeature;
  limit: number;
  used: number;
  remaining: number;
  /** ISO timestamp when the current hourly window ends and credits reset. */
  resetsAt: string;
};

const FEATURES: AiFeature[] = ["assistant", "textbook_pdf", "transcript_extract"];

export function isAiFeature(value: unknown): value is AiFeature {
  return typeof value === "string" && (FEATURES as string[]).includes(value);
}

/**
 * Validates one peek_ai_request row (or the API route's JSON). Returns null
 * for anything malformed so the UI can say "unavailable" instead of showing
 * invented numbers.
 */
export function parseAiCreditsStatus(row: unknown): AiCreditsStatus | null {
  if (!row || typeof row !== "object") return null;
  const record = row as Record<string, unknown>;
  const feature = record.feature;
  const limit = Number(record.credit_limit ?? record.limit);
  const used = Number(record.used);
  const remaining = Number(record.remaining);
  const resetsAt = record.resets_at ?? record.resetsAt;
  if (!isAiFeature(feature)) return null;
  if (![limit, used, remaining].every((n) => Number.isInteger(n) && n >= 0)) return null;
  if (limit === 0 || used > limit || remaining !== limit - used) return null;
  if (typeof resetsAt !== "string" || Number.isNaN(Date.parse(resetsAt))) return null;
  return { feature, limit, used, remaining, resetsAt: new Date(resetsAt).toISOString() };
}

/** "resets 04:00 · in 23 min" — local clock time plus a plain countdown. */
export function formatReset(resetsAt: string, now: Date = new Date()): string {
  const reset = new Date(resetsAt);
  const clock = reset.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const minutes = Math.ceil((reset.getTime() - now.getTime()) / 60_000);
  if (minutes <= 0) return `resets ${clock} · now`;
  if (minutes === 1) return `resets ${clock} · in 1 min`;
  return `resets ${clock} · in ${minutes} min`;
}

/** "9 of 12 PDF credits left · resets 04:00 · in 23 min" */
export function formatCreditsLine(status: AiCreditsStatus, label: string, now: Date = new Date()): string {
  return `${status.remaining} of ${status.limit} ${label} credits left · ${formatReset(status.resetsAt, now)}`;
}
