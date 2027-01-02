/**
 * Eddy operations: kill switch, structured run metrics, and the
 * live-eval cost guard (Eddy audit fix Stage 5 — proof).
 *
 * Metrics reconstruct a failure by stage / error class / model /
 * steps / charge outcome / latency bucket WITHOUT content: the
 * builder only accepts enums and numbers, allowlists every string,
 * and drops anything else, so goal/document/label/topic text has
 * no field to land in. Tests pin the exact field set.
 */

/* ------------------------------------------------------------------ */
/* Kill switch                                                         */
/* ------------------------------------------------------------------ */

const ENABLED_VALUES = new Set(["", "true", "1", "yes", "on", "enabled"]);
const DISABLED_VALUES = new Set(["false", "0", "no", "off", "disabled"]);

/**
 * Tolerant, fail-closed kill switch. The audit found only the exact
 * string "false" disabled Eddy, so `AGENT_ENABLED=FALSE` or a stray
 * space silently left it on. Now case/whitespace variants of the
 * usual booleans work, unset/empty means enabled (the default), and
 * any unrecognised non-empty value disables — a kill switch an
 * operator reached for must never fail open because of a typo. The
 * panel shows the disabled state honestly, so a typo is visible
 * and fixable rather than silent.
 */
export function agentEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.AGENT_ENABLED;
  if (raw === undefined) return true;
  const value = raw.trim().toLowerCase();
  if (DISABLED_VALUES.has(value)) return false;
  return ENABLED_VALUES.has(value);
}

/**
 * Revocation of already-issued proposals: a spend execution that
 * carries the Eddy approval header is refused (before any claim or
 * charge) while the kill switch is off. The header is not a
 * security boundary against the account owner — they can spend
 * their own credits directly, exactly as with the unkeyed approval
 * hash — it exists so the honest client path, which is the only
 * path a document-steered proposal can take, stops when Eddy is
 * turned off. Local proposals are revoked at the approval-claim
 * route, which needs no header.
 */
export const EDDY_APPROVAL_HEADER = "x-eddy-approval";

export function eddyApprovalRevoked(
  headerValue: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(headerValue) && !agentEnabled(env);
}

export const AGENT_DISABLED_BODY = {
  error:
    "Eddy is turned off right now, so this proposal was revoked and nothing was charged. The study assistant still works as normal.",
  agentDisabled: true,
  code: "agent_disabled",
} as const;

/* ------------------------------------------------------------------ */
/* Structured run metrics (no content)                                 */
/* ------------------------------------------------------------------ */

export type AgentMetricStage =
  | "disabled" | "settings" | "budget" | "charge" | "harness"
  | "refund" | "approval" | "route";
export type AgentChargeOutcome =
  | "no-charge" | "charged" | "refunded" | "refund-failed" | "not-needed";

const STAGES = new Set<string>([
  "disabled", "settings", "budget", "charge", "harness", "refund",
  "approval", "route",
]);
const CHARGE_OUTCOMES = new Set<string>([
  "no-charge", "charged", "refunded", "refund-failed", "not-needed",
]);
const STATUSES = new Set<string>([
  "completed", "needs-approval", "failed", "escalated",
  "refused-budget", "step-cap", "disabled", "settings",
  "limited", "unavailable", "claimed", "revoked-disabled",
  "revoked-expired", "duplicate", "error",
]);
const ERROR_CLASSES = new Set<string>([
  "none", "provider-limit", "timeout", "aborted", "model-unavailable",
  "request-rejected", "provider-error", "unknown", "account-limit",
  "charge-unavailable", "refund-failed", "step-cap", "empty-answer",
  "budget", "disabled", "expired", "duplicate", "route-error",
]);
const CONFIDENCE = new Set<string>(["high", "medium", "low", "none"]);
const MODEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RUN_ID_SHAPE = /^[A-Za-z0-9-]{8,64}$/;

/** Coarse latency buckets: enough to spot regressions, no timing oracle. */
export function latencyBucket(latencyMs: number): string {
  if (!Number.isFinite(latencyMs) || latencyMs < 0) return "unknown";
  if (latencyMs < 1_000) return "lt1s";
  if (latencyMs < 5_000) return "1-5s";
  if (latencyMs < 15_000) return "5-15s";
  if (latencyMs < 30_000) return "15-30s";
  if (latencyMs < 60_000) return "30-60s";
  return "gte60s";
}

const int = (value: number | undefined, max: number): number =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(0, Math.floor(value))) : 0;
const pick = (value: string | undefined, allowed: Set<string>, fallback: string): string =>
  value !== undefined && allowed.has(value) ? value : fallback;

export type AgentRunMetricInput = {
  runId: string;
  stage: AgentMetricStage;
  status: string;
  errorClass?: string;
  model?: string;
  modelAttempts?: number;
  steps?: number;
  toolSuccesses?: number;
  proposalCount?: number;
  proposedAssistant?: number;
  proposedDocument?: number;
  baseCharged?: number;
  chargeOutcome: AgentChargeOutcome;
  latencyMs: number;
  degraded?: boolean;
  confidence?: string;
  citationCount?: number;
  budgetCredits?: number;
};

/**
 * The exact, pinned field set of one `agent.run` metric record.
 * Every value is an enum, a bounded count, a bucket, or a
 * shape-checked identifier (run id / model name). There is no
 * free-text field by construction.
 */
export function buildAgentRunMetric(
  input: AgentRunMetricInput,
): Record<string, string | number | boolean> {
  return {
    runId: RUN_ID_SHAPE.test(input.runId) ? input.runId : "unknown",
    stage: pick(input.stage, STAGES, "route"),
    status: pick(input.status, STATUSES, "error"),
    errorClass: pick(input.errorClass, ERROR_CLASSES, "unknown"),
    model: input.model && MODEL_SHAPE.test(input.model) ? input.model : "none",
    modelAttempts: int(input.modelAttempts, 16),
    steps: int(input.steps, 64),
    toolSuccesses: int(input.toolSuccesses, 64),
    proposalCount: int(input.proposalCount, 32),
    proposedAssistant: int(input.proposedAssistant, 1_000),
    proposedDocument: int(input.proposedDocument, 1_000),
    baseCharged: int(input.baseCharged, 1_000),
    chargeOutcome: pick(input.chargeOutcome, CHARGE_OUTCOMES, "no-charge"),
    latencyMs: int(input.latencyMs, 600_000),
    latencyBucket: latencyBucket(input.latencyMs),
    degraded: input.degraded === true,
    confidence: pick(input.confidence, CONFIDENCE, "none"),
    citationCount: int(input.citationCount, 128),
    budgetCredits: int(input.budgetCredits, 1_000),
  };
}

export const AGENT_METRIC_FIELDS = Object.keys(buildAgentRunMetric({
  runId: "00000000-0000-4000-8000-000000000000",
  stage: "route", status: "completed", chargeOutcome: "charged",
  latencyMs: 0,
})).sort();

/**
 * Error class for a finished harness outcome, reconstructed from
 * the minimised audit entries (kind/counts only) plus status.
 * Model-failure entries carry `step N <kind> [status]`; the kind
 * is an enum from classifyAgentModelError, never provider text.
 */
export function agentErrorClass(outcome: {
  status: string;
  audit?: { action: string; detail: string }[];
}): string {
  for (const entry of outcome.audit ?? []) {
    if (entry.action !== "model-failed") continue;
    const kind = entry.detail.match(/^step \d+ ([a-z-]+)/)?.[1];
    if (kind && ERROR_CLASSES.has(kind)) return kind;
  }
  switch (outcome.status) {
    case "completed":
    case "escalated":
      return "none";
    case "step-cap":
      return "step-cap";
    case "empty-answer":
      return "empty-answer";
    case "refused-budget":
      return "budget";
    default:
      return "unknown";
  }
}

/* ------------------------------------------------------------------ */
/* Live-eval cost guard                                                */
/* ------------------------------------------------------------------ */

export type LiveEvalGuard =
  | { ok: true; maxRuns: number; maxCredits: number; maxTokens: number }
  | { ok: false; reason: string };

const cap = (raw: string | undefined): number | null => {
  if (raw === undefined || raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : null;
};

/**
 * Hard guard for the opt-in live-model eval. Refuses unless every
 * condition holds: explicit opt-in, a key, explicit positive caps
 * for runs / credit-equivalent / estimated tokens, caps inside the
 * ceilings below, and not CI (live evals never run in CI, even if
 * someone sets the opt-in there). The credit cap is the internal
 * assistant-credit equivalent of the runs (base run cost each);
 * the token cap is enforced by the script's counting model wrapper
 * before each provider call, so an over-cap call never starts.
 */
export const LIVE_EVAL_CEILINGS = {
  maxRuns: 6, maxCredits: 12, maxTokens: 120_000,
} as const;

export function liveEvalGuard(
  env: Record<string, string | undefined>,
): LiveEvalGuard {
  if (env.CI && env.CI.trim().toLowerCase() !== "false") {
    return { ok: false, reason: "live evals never run in CI" };
  }
  const optIn = env.EDDY_LIVE_EVAL?.trim().toLowerCase();
  if (optIn !== "1" && optIn !== "true") {
    return { ok: false, reason: "set EDDY_LIVE_EVAL=1 to opt in" };
  }
  if (!env.GEMINI_API_KEY?.trim()) {
    return { ok: false, reason: "GEMINI_API_KEY is not set" };
  }
  const maxRuns = cap(env.EDDY_LIVE_EVAL_MAX_RUNS);
  const maxCredits = cap(env.EDDY_LIVE_EVAL_MAX_CREDITS);
  const maxTokens = cap(env.EDDY_LIVE_EVAL_MAX_TOKENS);
  if (maxRuns === null || maxCredits === null || maxTokens === null) {
    return {
      ok: false,
      reason:
        "explicit caps required: EDDY_LIVE_EVAL_MAX_RUNS, " +
        "EDDY_LIVE_EVAL_MAX_CREDITS and EDDY_LIVE_EVAL_MAX_TOKENS " +
        "must all be positive integers",
    };
  }
  if (
    maxRuns > LIVE_EVAL_CEILINGS.maxRuns ||
    maxCredits > LIVE_EVAL_CEILINGS.maxCredits ||
    maxTokens > LIVE_EVAL_CEILINGS.maxTokens
  ) {
    return {
      ok: false,
      reason:
        `caps exceed ceilings (runs <= ${LIVE_EVAL_CEILINGS.maxRuns}, ` +
        `credits <= ${LIVE_EVAL_CEILINGS.maxCredits}, ` +
        `tokens <= ${LIVE_EVAL_CEILINGS.maxTokens})`,
    };
  }
  return { ok: true, maxRuns, maxCredits, maxTokens };
}
