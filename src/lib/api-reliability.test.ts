import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  API_BODY_CAPS,
  ExtractionBusyError,
  ExtractionGate,
  IdempotencyGuard,
  abortableSleep,
  createRouteDeadline,
  readBodyBytes,
  readFormDataBody,
  readJsonBody,
} from "./api-reliability";

function streamOf(chunks: Uint8Array[], onCancel?: () => void) {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++]);
      else controller.close();
    },
    cancel() { onCancel?.(); },
  });
}

function source(chunks: Uint8Array[], headers: Record<string, string> = {}, onCancel?: () => void) {
  return { headers: new Headers(headers), body: streamOf(chunks, onCancel) };
}

const enc = (text: string) => new TextEncoder().encode(text);

test("chunked oversized body is rejected by actual byte count and cancelled early", async () => {
  let cancelled = false;
  // No Content-Length at all (chunked): 3 chunks of 10 bytes, cap 25.
  const result = await readBodyBytes(
    source([enc("0123456789"), enc("0123456789"), enc("0123456789")], {}, () => { cancelled = true; }),
    25,
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.kind, "too_large");
  assert.equal(cancelled, true);
});

test("lying Content-Length (too small) cannot bypass the cap", async () => {
  const result = await readJsonBody(
    source([enc('{"a":"'), enc("x".repeat(100)), enc('"}')], { "content-length": "2" }),
    32,
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.kind, "too_large");
});

test("lying Content-Length (too large) is a fast-path rejection without reading", async () => {
  let pulled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { pulled = true; controller.enqueue(enc("{}")); controller.close(); },
  });
  const result = await readBodyBytes(
    { headers: new Headers({ "content-length": "999999" }), body },
    1024,
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kind, "too_large");
    assert.equal(result.bytesSeen, 999999);
  }
  assert.equal(pulled, false);
});

test("malformed Content-Length falls through to actual counting", async () => {
  const ok = await readJsonBody(source([enc('{"a":1}')], { "content-length": "banana" }), 1024);
  assert.equal(ok.ok, true);
  const over = await readJsonBody(
    source([enc("x".repeat(50))], { "content-length": "-5" }),
    10,
  );
  assert.equal(over.ok, false);
});

test("cap boundary is exact: at cap passes, cap+1 fails", async () => {
  const atCap = await readBodyBytes(source([enc("x".repeat(64))]), 64);
  assert.equal(atCap.ok, true);
  if (atCap.ok) assert.equal(atCap.bytes, 64);
  const overCap = await readBodyBytes(source([enc("x".repeat(64)), enc("y")]), 64);
  assert.equal(overCap.ok, false);
  if (!overCap.ok) assert.equal(overCap.kind, "too_large");
});

test("empty and absent bodies read as zero bytes; invalid JSON is invalid, not too_large", async () => {
  const absent = await readBodyBytes({ headers: new Headers(), body: null }, 10);
  assert.deepEqual(absent, { ok: true, value: new Uint8Array(0), bytes: 0 });
  const invalid = await readJsonBody(source([enc("{nope")]), 1024);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.kind, "invalid");
});

test("multipart body is capped on the whole envelope before parsing", async () => {
  const boundary = "----colosseumtest";
  const envelope = [
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="t.pdf"\r\nContent-Type: application/pdf\r\n\r\n`,
    "x".repeat(500),
    `\r\n--${boundary}--\r\n`,
  ].join("");
  const headers = { "content-type": `multipart/form-data; boundary=${boundary}` };
  const over = await readFormDataBody(source([enc(envelope)], headers), 128);
  assert.equal(over.ok, false);
  if (!over.ok) assert.equal(over.kind, "too_large");

  const under = await readFormDataBody(source([enc(envelope)], headers), 4096);
  assert.equal(under.ok, true);
  if (under.ok) {
    const file = under.value.get("file");
    assert.ok(file instanceof File);
    assert.equal(file.size, 500);
  }
});

test("client abort during body read returns aborted, not a partial body", async () => {
  const controller = new AbortController();
  const body = new ReadableStream<Uint8Array>({
    start(stream) { stream.enqueue(enc("partial")); },
    // Then hang: the abort, not the cap, must end the read.
  });
  const pending = readBodyBytes(
    { headers: new Headers(), body, signal: controller.signal },
    1024 * 1024,
  );
  controller.abort();
  const result = await pending;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.kind, "aborted");
});

test("deadline distinguishes budget timeout from client abort and caps attempts", async () => {
  const client = new AbortController();
  const deadline = createRouteDeadline(client.signal, 50);
  assert.ok(deadline.attemptTimeoutMs(60_000) <= 50);
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(deadline.signal.aborted, true);
  assert.equal(deadline.timedOut(), true);
  assert.equal(deadline.clientAborted(), false);
  deadline.dispose();

  const client2 = new AbortController();
  const deadline2 = createRouteDeadline(client2.signal, 60_000);
  client2.abort();
  assert.equal(deadline2.signal.aborted, true);
  assert.equal(deadline2.clientAborted(), true);
  assert.equal(deadline2.timedOut(), false);
  deadline2.dispose();
});

test("abortableSleep rejects on abort instead of waiting out the poll", async () => {
  const controller = new AbortController();
  const pending = abortableSleep(60_000, controller.signal);
  controller.abort();
  await assert.rejects(pending);
});

test("extraction gate caps concurrency, queues FIFO, and times out the queue", async () => {
  const gate = new ExtractionGate({
    maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 250,
    maxPerUserInFlight: 5, maxPerUserPerWindow: 100, windowMs: 60_000,
  });
  const release1 = await gate.acquire("user-a");
  const queued = gate.acquire("user-b");
  // Queue is full now: a third request is refused busy (503), not queued forever.
  await assert.rejects(gate.acquire("user-c"), (error: unknown) => {
    assert.ok(error instanceof ExtractionBusyError);
    assert.equal(error.status, 503);
    assert.equal(error.code, "extraction_busy");
    return true;
  });
  // The queued request times out honestly while the slot is held.
  await assert.rejects(queued, (error: unknown) => {
    assert.ok(error instanceof ExtractionBusyError);
    assert.equal(error.status, 503);
    return true;
  });
  release1();
  assert.deepEqual(gate.stats, { running: 0, queued: 0 });
  // After release, admission works again; release is idempotent.
  const release2 = await gate.acquire("user-a");
  release2();
  release2();
  assert.deepEqual(gate.stats, { running: 0, queued: 0 });
});

test("extraction gate hands the slot to the queued request on release", async () => {
  const gate = new ExtractionGate({
    maxConcurrent: 1, maxQueue: 4, queueTimeoutMs: 5_000,
    maxPerUserInFlight: 5, maxPerUserPerWindow: 100, windowMs: 60_000,
  });
  const release1 = await gate.acquire("user-a");
  let granted = false;
  const queued = gate.acquire("user-b").then((release) => { granted = true; return release; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(granted, false);
  release1();
  const release2 = await queued;
  assert.equal(granted, true);
  release2();
});

test("extraction gate throttles one user without blocking others", async () => {
  let now = 1_000_000;
  const gate = new ExtractionGate({
    maxConcurrent: 4, maxQueue: 4, queueTimeoutMs: 5_000,
    maxPerUserInFlight: 1, maxPerUserPerWindow: 2, windowMs: 60_000,
    now: () => now,
  });
  const release = await gate.acquire("user-a", undefined, { throttle: true });
  // Same user already in flight -> 429 user limit.
  await assert.rejects(gate.acquire("user-a"), (error: unknown) => {
    assert.ok(error instanceof ExtractionBusyError);
    assert.equal(error.status, 429);
    assert.equal(error.code, "extraction_user_limit");
    return true;
  });
  // Another user is unaffected.
  const other = await gate.acquire("user-b");
  other();
  release();
  // Window throttle: two starts already recorded for user-a? Only one
  // successful start; run one more, then the third start is refused.
  (await gate.acquire("user-a", undefined, { throttle: true }))();
  await assert.rejects(gate.acquire("user-a", undefined, { throttle: true }), ExtractionBusyError);
  now += 61_000;
  (await gate.acquire("user-a", undefined, { throttle: true }))();
});

test("idempotency guard: duplicate in flight and completed are refused, failure releases", () => {
  let now = 0;
  const guard = new IdempotencyGuard(60_000, () => now);
  const first = guard.claim("study-set", "user-a", "key-12345678");
  assert.equal(first.state, "claimed");
  assert.equal(guard.claim("study-set", "user-a", "key-12345678").state, "duplicate_in_flight");
  // Same key, different user or route: independent.
  assert.equal(guard.claim("study-set", "user-b", "key-12345678").state, "claimed");
  assert.equal(guard.claim("textbook", "user-a", "key-12345678").state, "claimed");
  if (first.state === "claimed") first.settle(true);
  assert.equal(guard.claim("study-set", "user-a", "key-12345678").state, "duplicate_completed");
  now += 61_000;
  assert.equal(guard.claim("study-set", "user-a", "key-12345678").state, "claimed");

  const failing = guard.claim("assistant", "user-a", "key-abcdefgh");
  assert.equal(failing.state, "claimed");
  if (failing.state === "claimed") failing.settle(false);
  assert.equal(guard.claim("assistant", "user-a", "key-abcdefgh").state, "claimed");
  // Missing/malformed keys never block a request.
  assert.equal(guard.claim("assistant", "user-a", null).state, "no_key");
  assert.equal(guard.claim("assistant", "user-a", "x").state, "no_key");
});

test("every API route reads bodies through the bounded reader (source pin)", () => {
  const routes: Record<string, string> = {
    agent: "src/app/api/agent/route.ts",
    agentApproval: "src/app/api/agent/approval/route.ts",
    academicRecords: "src/app/api/academic-records/route.ts",
    documentMarkdown: "src/app/api/document-markdown/route.ts",
    academicExtract: "src/app/api/academic-extract/route.ts",
    accountDelete: "src/app/api/account/route.ts",
    assistant: "src/app/api/assistant/route.ts",
    assistantPhoto: "src/app/api/assistant/photo/route.ts",
    studySet: "src/app/api/study-set/route.ts",
    textbook: "src/app/api/textbook/route.ts",
  };
  for (const [cap, path] of Object.entries(routes)) {
    const sourceText = readFileSync(path, "utf8");
    assert.match(sourceText, /readJsonBody|readFormDataBody/, `${path} must use the bounded reader`);
    assert.match(sourceText, new RegExp(`API_BODY_CAPS\\.${cap}\\b`), `${path} must use its cap`);
    assert.doesNotMatch(sourceText, /request\.(json|formData|text|arrayBuffer)\(/, `${path} must not buffer unbounded`);
    assert.doesNotMatch(sourceText, /content-length/, `${path} must not trust Content-Length`);
  }
  // No-body routes never read a body at all.
  for (const path of ["src/app/api/ai-credits/route.ts", "src/app/api/ping/route.ts"]) {
    const sourceText = readFileSync(path, "utf8");
    assert.doesNotMatch(sourceText, /request\.(json|formData|text|arrayBuffer)\(/, path);
  }
  // Caps stay sized to legitimate payloads.
  assert.ok(API_BODY_CAPS.studySet >= 150_000 * 4);
  assert.ok(API_BODY_CAPS.assistantPhoto >= 3_500_000);
  assert.ok(API_BODY_CAPS.academicExtract >= 15 * 1024 * 1024);
});

test("Stage A: slow body hits idle deadline and is cancelled", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull() { /* never delivers */ },
    cancel() { cancelled = true; },
  });
  const result = await readBodyBytes({ headers: new Headers(), body }, 1024, 20);
  assert.equal(result.ok, false);
  assert.equal(cancelled, true);
});

test("Stage A: claim/peek precede download; generation gate held in POST", () => {
  for (const route of ["study-set", "textbook"]) {
    const text = readFileSync(new URL(`../app/api/${route}/route.ts`, import.meta.url), "utf8");
    assert.ok(text.indexOf("claimDurableIdempotency") < text.indexOf(".download(storagePath)"), route);
    assert.ok(text.indexOf("peekAiCredits") < text.indexOf(".download(storagePath)"), route);
    assert.match(text, /documentGenerationGate\(\)\.acquire\(gateUser\.id/);
    assert.match(text, /if \(source\.markdown\) fileBuffer = new ArrayBuffer\(0\)/);
  }
  for (const route of ["assistant", "agent", "assistant/photo"]) {
    const text = readFileSync(new URL(`../app/api/${route}/route.ts`, import.meta.url), "utf8");
    assert.match(text, /providerGate\(\)\.acquire\("provider"/, route);
  }
});
