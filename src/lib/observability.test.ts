import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildHealthPayload,
  buildLogRecord,
  buildSentryEnvelope,
  extractErrorInfo,
  parseSentryDsn,
  reportServerError,
  sanitizeLogFields,
} from "./observability";

const DSN = "https://publickey123@o123.ingest.sentry.io/456";

describe("sanitizeLogFields", () => {
  test("keeps allow-listed primitives, drops objects and sensitive keys", () => {
    assert.deepEqual(
      sanitizeLogFields({
        route: "/api/assistant",
        status: 502,
        errors: 3,
        ok: false,
        nothing: null,
        nested: { email: "a@example.com" },
        list: [1, 2],
        token: "secret-token",
        authorization: "Bearer abc",
        email: "student@example.com",
        user_id: "123",
        apiKey: "key",
      }),
      {
        route: "/api/assistant",
        status: 502,
        errors: 3,
        ok: false,
        nothing: null,
      },
    );
  });

  test("redacts email/JWT/bearer-shaped values and truncates long strings", () => {
    const clean = sanitizeLogFields({
      a: "mail me at student@example.com please",
      b: "aaaaaaaa.bbbbbbbb.cccccccc",
      c: "Bearer abcdef",
      d: "x".repeat(500),
      e: "line one\nline two",
    });
    assert.equal(clean.a, "[redacted]");
    assert.equal(clean.b, "[redacted]");
    assert.equal(clean.c, "[redacted]");
    assert.equal((clean.d as string).length, 128);
    assert.equal(clean.e, "line one line two");
  });
});

describe("extractErrorInfo / buildLogRecord", () => {
  test("keeps name/status/code, never the message", () => {
    const error = Object.assign(new Error("student@example.com blew up"), {
      status: 503,
      code: "overloaded",
    });
    assert.deepEqual(extractErrorInfo(error), {
      name: "Error",
      status: 503,
      code: "overloaded",
    });
    const line = JSON.stringify(
      buildLogRecord("error", "assistant.failed", { route: "/api/assistant" }, error),
    );
    assert.ok(!line.includes("student@example.com"));
    assert.ok(!line.includes("blew up"));
    const record = JSON.parse(line) as Record<string, unknown>;
    assert.equal(record.level, "error");
    assert.equal(record.event, "assistant.failed");
    assert.equal(record.errorStatus, 503);
  });

  test("handles non-Error throwables and storage-style error objects", () => {
    assert.deepEqual(extractErrorInfo("nope"), { name: "UnknownError" });
    assert.deepEqual(extractErrorInfo(null), { name: "UnknownError" });
    assert.deepEqual(
      extractErrorInfo({ name: "StorageError", message: "secret path" }),
      { name: "StorageError" },
    );
    assert.deepEqual(extractErrorInfo({ code: "42501", message: "rls" }), {
      name: "UnknownError",
      code: "42501",
    });
  });

  test("invalid event names are replaced", () => {
    assert.equal(
      buildLogRecord("info", "Bad Event! with spaces").event,
      "server_event",
    );
  });
});

describe("parseSentryDsn", () => {
  test("parses a standard DSN into an envelope URL", () => {
    assert.deepEqual(parseSentryDsn(DSN), {
      publicKey: "publickey123",
      envelopeUrl: "https://o123.ingest.sentry.io/api/456/envelope/",
    });
  });

  test("rejects missing, malformed, insecure, or keyless DSNs", () => {
    for (const dsn of [
      undefined,
      "",
      "not a url",
      "http://publickey@o123.ingest.sentry.io/456",
      "https://o123.ingest.sentry.io/456",
      "https://publickey@o123.ingest.sentry.io/not-a-project",
    ]) {
      assert.equal(parseSentryDsn(dsn), null, String(dsn));
    }
  });

  test("allows http only for local self-hosted Sentry", () => {
    assert.equal(
      parseSentryDsn("http://key@localhost:9000/1")?.envelopeUrl,
      "http://localhost:9000/api/1/envelope/",
    );
  });
});

describe("reportServerError", () => {
  test("without SENTRY_DSN it only logs and never fetches", async () => {
    const lines: string[] = [];
    let fetches = 0;
    const sent = await reportServerError(
      "assistant.failed",
      new Error("boom"),
      { route: "/api/assistant" },
      {
        env: {},
        logger: (line) => lines.push(line),
        fetch: async () => {
          fetches += 1;
        },
        throttle: new Map(),
      },
    );
    assert.equal(sent, false);
    assert.equal(fetches, 0);
    assert.equal(lines.length, 1);
    assert.ok(!lines[0].includes("boom"));
  });

  test("with SENTRY_DSN it posts a PII-free envelope", async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const sent = await reportServerError(
      "assistant.failed",
      Object.assign(new Error("student@example.com secret"), { status: 502 }),
      { route: "/api/assistant", email: "student@example.com" },
      {
        env: { SENTRY_DSN: DSN, APP_VERSION: "1.2.3", NODE_ENV: "production" },
        logger: () => {},
        fetch: async (url, init) => {
          calls.push({ url, headers: init.headers, body: init.body });
        },
        throttle: new Map(),
        now: () => Date.parse("2026-12-26T00:00:00Z"),
      },
    );
    assert.equal(sent, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://o123.ingest.sentry.io/api/456/envelope/");
    assert.match(calls[0].headers["X-Sentry-Auth"], /sentry_key=publickey123/);
    assert.ok(!calls[0].body.includes("student@example.com"));
    assert.ok(!calls[0].body.includes("secret"));
    const [headerLine, itemLine, payloadLine] = calls[0].body.split("\n");
    const payload = JSON.parse(payloadLine) as {
      event_id: string;
      message: { formatted: string };
      release?: string;
      tags: Record<string, string>;
      exception: { values: { type: string }[] };
    };
    assert.equal(JSON.parse(headerLine).event_id, payload.event_id);
    assert.equal(JSON.parse(itemLine).type, "event");
    assert.equal(
      JSON.parse(itemLine).length,
      new TextEncoder().encode(payloadLine).length,
    );
    assert.equal(payload.message.formatted, "assistant.failed");
    assert.equal(payload.release, "1.2.3");
    assert.equal(payload.tags.route, "/api/assistant");
    assert.equal(payload.tags.error_status, "502");
    assert.equal(payload.exception.values[0].type, "Error");
  });

  test("throttles repeat sends of the same event, fetch failure is swallowed", async () => {
    const throttle = new Map<string, number>();
    let fetches = 0;
    const deps = {
      env: { SENTRY_DSN: DSN },
      logger: () => {},
      throttle,
      now: () => 1_000_000,
      fetch: async () => {
        fetches += 1;
        throw new Error("network down");
      },
    };
    assert.equal(await reportServerError("assistant.failed", new Error("x"), {}, deps), false);
    assert.equal(await reportServerError("assistant.failed", new Error("x"), {}, deps), false);
    assert.equal(fetches, 1);
    // A different event is not throttled by the first.
    await reportServerError("textbook.failed", new Error("x"), {}, deps);
    assert.equal(fetches, 2);
  });
});

describe("buildSentryEnvelope", () => {
  test("omits release when APP_VERSION is unsafe", () => {
    const dsn = parseSentryDsn(DSN);
    assert.ok(dsn);
    const envelope = buildSentryEnvelope(
      dsn,
      "assistant.failed",
      new Error("x"),
      {},
      { APP_VERSION: "v1; rm -rf" },
      new Date(0),
      "abc123",
    );
    assert.ok(!envelope.body.includes("rm -rf"));
    assert.ok(!envelope.body.includes("release"));
  });
});

describe("buildHealthPayload", () => {
  test("reports version, uptime, and configured booleans without secrets", () => {
    const payload = buildHealthPayload(
      {
        APP_VERSION: "2026.12.26",
        NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
        NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-secret-value",
        GEMINI_API_KEY: "gemini-secret-value",
      },
      3661.9,
    );
    assert.deepEqual(payload, {
      ok: true,
      version: "2026.12.26",
      uptimeSeconds: 3661,
      checks: { supabase: true, ai: true },
    });
    const json = JSON.stringify(payload);
    assert.ok(!json.includes("secret"));
    assert.ok(!json.includes("supabase.co"));
    assert.ok(json.length < 200);
  });

  test("falls back to short commit, then unknown; checks go false", () => {
    assert.equal(
      buildHealthPayload({ RENDER_GIT_COMMIT: "f826d8c1234567890" }, 1).version,
      "f826d8c",
    );
    const bare = buildHealthPayload({}, -5);
    assert.equal(bare.version, "unknown");
    assert.equal(bare.uptimeSeconds, 0);
    assert.deepEqual(bare.checks, { supabase: false, ai: false });
    assert.equal(bare.ok, true);
  });

  test("unsafe APP_VERSION is not echoed", () => {
    assert.equal(
      buildHealthPayload({ APP_VERSION: "x y z; secret" }, 1).version,
      "unknown",
    );
  });
});
