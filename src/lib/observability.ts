/**
 * Minimal server observability with no new dependency.
 *
 * - Structured single-line JSON logs for API error paths.
 * - Optional Sentry reporting via the envelope HTTP API, enabled only when
 *   SENTRY_DSN is set. Fire-and-forget with a short timeout and a per-event
 *   throttle so an error loop cannot burn quota or slow responses.
 * - Health payload builder for /api/ping.
 *
 * Privacy: error messages, stacks, request bodies, user ids, emails and
 * credentials are never logged or sent. Only the event name, the error
 * type name, a numeric status / short code, and allow-listed primitive
 * fields (route, feature, counts) leave the process.
 */

export type LogLevel = "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;
export type SanitizedFields = Record<string, string | number | boolean | null>;

const SENSITIVE_KEY =
  /token|secret|password|passwd|authorization|cookie|credential|api[-_]?key|email|phone|address|session|user[-_]?id/i;
const SAFE_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const SAFE_EVENT = /^[a-z][a-z0-9_.-]{0,79}$/;
const EMAIL_SHAPE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const JWT_SHAPE = /[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
const MAX_FIELD_LENGTH = 128;

export function sanitizeEventName(event: string): string {
  return SAFE_EVENT.test(event) ? event : "server_event";
}

export function sanitizeLogFields(fields: LogFields = {}): SanitizedFields {
  const clean: SanitizedFields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!SAFE_KEY.test(key) || SENSITIVE_KEY.test(key)) continue;
    if (value === null || typeof value === "boolean") {
      clean[key] = value;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      clean[key] = value;
    } else if (typeof value === "string") {
      const flattened = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
      clean[key] =
        EMAIL_SHAPE.test(flattened) ||
        JWT_SHAPE.test(flattened) ||
        /^Bearer\s/i.test(flattened)
          ? "[redacted]"
          : flattened.slice(0, MAX_FIELD_LENGTH);
    }
    // Objects/arrays/functions are dropped: no nested surprises, no PII.
  }
  return clean;
}

export type ErrorInfo = { name: string; status?: number; code?: string };

/** Error type/status/code only — never the message or stack. */
export function extractErrorInfo(error: unknown): ErrorInfo {
  const info: ErrorInfo = { name: "UnknownError" };
  if (!error || typeof error !== "object") return info;
  const record = error as Record<string, unknown>;
  if (
    typeof record.name === "string" &&
    /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(record.name)
  ) {
    info.name = record.name;
  }
  const status = record.status ?? record.statusCode;
  if (typeof status === "number" && status >= 100 && status <= 599) {
    info.status = status;
  }
  if (
    typeof record.code === "string" &&
    /^[A-Za-z0-9_-]{1,64}$/.test(record.code)
  ) {
    info.code = record.code;
  } else if (typeof record.code === "number" && Number.isFinite(record.code)) {
    info.code = String(record.code);
  }
  return info;
}

export function buildLogRecord(
  level: LogLevel,
  event: string,
  fields: LogFields = {},
  error?: unknown,
  now: Date = new Date(),
): Record<string, unknown> {
  const record: Record<string, unknown> = {
    ts: now.toISOString(),
    level,
    event: sanitizeEventName(event),
    ...sanitizeLogFields(fields),
  };
  if (error !== undefined && error !== null) {
    const info = extractErrorInfo(error);
    record.errorName = info.name;
    if (info.status !== undefined) record.errorStatus = info.status;
    if (info.code !== undefined) record.errorCode = info.code;
  }
  return record;
}

type Logger = (line: string) => void;

export function logServerEvent(
  level: LogLevel,
  event: string,
  fields: LogFields = {},
  error?: unknown,
  logger?: Logger,
): void {
  try {
    const line = JSON.stringify(buildLogRecord(level, event, fields, error));
    if (logger) logger(line);
    else if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.info(line);
  } catch {
    // Logging must never break the request it describes.
  }
}

/* ------------------------------------------------------------------ */
/* Sentry (env-gated, envelope API, no SDK)                            */
/* ------------------------------------------------------------------ */

export type SentryDsn = {
  publicKey: string;
  envelopeUrl: string;
};

export function parseSentryDsn(
  dsn: string | null | undefined,
): SentryDsn | null {
  if (!dsn) return null;
  try {
    const url = new URL(dsn.trim());
    const isLocal =
      url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !(isLocal && url.protocol === "http:")) {
      return null;
    }
    const publicKey = url.username;
    const projectId = url.pathname.replace(/\//g, "");
    if (!publicKey || !/^\d+$/.test(projectId)) return null;
    // Preserve a path prefix for self-hosted Sentry behind a sub-path.
    const prefix = url.pathname.slice(0, url.pathname.lastIndexOf("/"));
    return {
      publicKey,
      envelopeUrl: `${url.origin}${prefix}/api/${projectId}/envelope/`,
    };
  } catch {
    return null;
  }
}

function sanitizeVersion(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed) ? trimmed : null;
}

export function buildSentryEnvelope(
  dsn: SentryDsn,
  event: string,
  error: unknown,
  fields: LogFields,
  env: Record<string, string | undefined>,
  now: Date,
  eventId: string,
): { url: string; headers: Record<string, string>; body: string } {
  const safeEvent = sanitizeEventName(event);
  const clean = sanitizeLogFields(fields);
  const info = extractErrorInfo(error);
  const tags: Record<string, string> = {};
  for (const key of ["route", "feature", "operation"] as const) {
    if (typeof clean[key] === "string") tags[key] = clean[key] as string;
  }
  if (info.status !== undefined) tags.error_status = String(info.status);
  if (info.code !== undefined) tags.error_code = info.code;

  const payload: Record<string, unknown> = {
    event_id: eventId,
    timestamp: now.toISOString(),
    level: "error",
    platform: "node",
    logger: "colosseum-server",
    environment:
      sanitizeVersion(env.SENTRY_ENVIRONMENT) ??
      sanitizeVersion(env.NODE_ENV) ??
      "production",
    message: { formatted: safeEvent },
    tags,
    extra: clean,
    exception: { values: [{ type: info.name, value: safeEvent }] },
  };
  const release = sanitizeVersion(env.APP_VERSION);
  if (release) payload.release = release;

  const payloadJson = JSON.stringify(payload);
  const body = [
    JSON.stringify({ event_id: eventId, sent_at: now.toISOString() }),
    JSON.stringify({
      type: "event",
      length: new TextEncoder().encode(payloadJson).length,
    }),
    payloadJson,
    "",
  ].join("\n");

  return {
    url: dsn.envelopeUrl,
    headers: {
      "Content-Type": "application/x-sentry-envelope",
      "X-Sentry-Auth":
        `Sentry sentry_version=7, sentry_client=colosseum/1.0, ` +
        `sentry_key=${dsn.publicKey}`,
    },
    body,
  };
}

type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<unknown>;

export type ReportDeps = {
  env?: Record<string, string | undefined>;
  fetch?: FetchLike;
  now?: () => number;
  logger?: Logger;
  throttle?: Map<string, number>;
};

const SENTRY_THROTTLE_MS = 60_000;
const sentryThrottle = new Map<string, number>();

/**
 * Log a server error as structured JSON and, when SENTRY_DSN is configured,
 * report it to Sentry (throttled to one send per event name per minute).
 * Never throws; resolves true only when a Sentry send was attempted and
 * did not fail. Callers on a response path should `void` this.
 */
export async function reportServerError(
  event: string,
  error?: unknown,
  fields: LogFields = {},
  deps: ReportDeps = {},
): Promise<boolean> {
  const env = deps.env ?? process.env;
  logServerEvent("error", event, fields, error, deps.logger);

  const dsn = parseSentryDsn(env.SENTRY_DSN);
  if (!dsn) return false;

  const safeEvent = sanitizeEventName(event);
  const throttle = deps.throttle ?? sentryThrottle;
  const nowMs = (deps.now ?? Date.now)();
  const lastSent = throttle.get(safeEvent);
  if (lastSent !== undefined && nowMs - lastSent < SENTRY_THROTTLE_MS) {
    return false;
  }
  if (throttle.size > 200) throttle.clear();
  throttle.set(safeEvent, nowMs);

  try {
    const envelope = buildSentryEnvelope(
      dsn,
      safeEvent,
      error,
      fields,
      env,
      new Date(nowMs),
      crypto.randomUUID().replace(/-/g, ""),
    );
    const doFetch: FetchLike =
      deps.fetch ?? ((url, init) => fetch(url, init));
    await doFetch(envelope.url, {
      method: "POST",
      headers: envelope.headers,
      body: envelope.body,
      signal:
        typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
          ? AbortSignal.timeout(2000)
          : undefined,
    });
    return true;
  } catch {
    // Observability must never break the request it describes.
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Health                                                              */
/* ------------------------------------------------------------------ */

export type HealthPayload = {
  ok: true;
  version: string;
  uptimeSeconds: number;
  checks: { supabase: boolean; ai: boolean };
};

/**
 * Tiny public health body: process is serving (`ok`), deploy version,
 * uptime, and whether core integrations are configured — booleans only,
 * never URLs, keys, or other secret values. `ok` stays true when a check
 * is false so keep-alive pings measure liveness, not configuration.
 */
export function buildHealthPayload(
  env: Record<string, string | undefined> = process.env,
  uptimeSeconds: number = process.uptime(),
): HealthPayload {
  const commit = env.RENDER_GIT_COMMIT?.trim();
  const version =
    sanitizeVersion(env.APP_VERSION) ??
    (commit && /^[0-9a-f]{7,40}$/i.test(commit)
      ? commit.slice(0, 7).toLowerCase()
      : null) ??
    sanitizeVersion(env.npm_package_version) ??
    "unknown";
  return {
    ok: true,
    version,
    uptimeSeconds: Math.max(0, Math.floor(uptimeSeconds)),
    checks: {
      supabase: Boolean(
        env.NEXT_PUBLIC_SUPABASE_URL && env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      ),
      ai: Boolean(env.GEMINI_API_KEY || env.GROQ_API_KEY),
    },
  };
}
