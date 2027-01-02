/**
 * Shared API reliability primitives (Stage 3): actual-byte request
 * body caps, route deadlines with client-abort propagation, a bounded
 * extraction gate, and a partial (in-memory) idempotency guard.
 *
 * Framework-free on purpose: routes own NextResponse shaping, this
 * module owns the counting/semaphore/deadline logic so it can be
 * unit-tested with synthetic streams (api-reliability.test.ts).
 *
 * Single-instance limit, stated plainly: the extraction gate
 * lives in process memory and bounds one Render instance. The
 * idempotency guard below is now only the pre-migration fallback:
 * durable claims live in Postgres (migration 0029,
 * src/lib/durable-idempotency.ts) once Archilles applies it.
 */

/* ------------------------------------------------------------------ */
/* Body caps                                                           */
/* ------------------------------------------------------------------ */

/**
 * Per-route request-body caps in BYTES (actual bytes read, never
 * Content-Length alone). Each cap is sized to the legitimate payload
 * its schema admits, including UTF-8/JSON-escaping headroom, so a
 * valid request is never rejected for being non-ASCII:
 *
 * - agent: goal (3k chars) + snapshot (160k markdown chars across
 *   24 documents, plus decks/tasks metadata). 160k chars can expand
 *   ~6x under JSON \uXXXX escaping; 2 MiB covers that plus metadata.
 * - academicRecords: 500 records x ~400 chars of fields.
 * - documentMarkdown: one storagePath (<=512 chars) and nothing else.
 * - academicExtract: one transcript file <=15 MiB plus multipart
 *   boundaries/fields (32 KiB allowance, as before).
 * - accountDelete: one typed confirmation email.
 * - assistant: 12 messages; user turns <=3k chars, model turns are
 *   sent back in full (schema admits 30k each before truncation).
 * - assistantPhoto: base64 image <=3,500,000 chars (~2.6 MiB decoded,
 *   client compresses to <=1600px JPEG) + question/history.
 * - studySet/textbook: canonical markdown <=150,000 chars; 1 MiB
 *   covers worst-case JSON escaping of that markdown plus fields.
 *   The document itself (<=50 MiB) is never in the request body —
 *   it is downloaded from private storage by path.
 * - noBody routes (GET ai-credits, ping, academic-records GET,
 *   account GET) never read a body, so there is nothing to buffer;
 *   the cap records that contract.
 */
export const API_BODY_CAPS = {
  agent: 2 * 1024 * 1024,
  agentApproval: 4 * 1024,
  academicRecords: 512 * 1024,
  documentMarkdown: 8 * 1024,
  academicExtract: 15 * 1024 * 1024 + 32 * 1024,
  accountDelete: 4 * 1024,
  assistant: 768 * 1024,
  assistantPhoto: 3_500_000 + 64 * 1024,
  studySet: 1024 * 1024,
  textbook: 1024 * 1024,
  noBody: 0,
} as const;

export type ApiBodyCapName = keyof typeof API_BODY_CAPS;

/** Route time budgets (ms): provider attempts + fallback + cleanup. */
export const API_ROUTE_BUDGETS_MS = {
  agent: 70_000, // harness deadline 60s + charge/refund
  agentApproval: 15_000, // one claim/settle RPC, no provider call
  academicRecords: 30_000,
  documentMarkdown: 60_000, // queue wait + 50 MiB download + extraction
  academicExtract: 100_000, // two Gemini attempts at 45s + parse
  accountDelete: 120_000, // storage listing/removal batches + RPC
  accountExport: 60_000,
  assistant: 90_000, // council members in parallel + judge attempts
  assistantPhoto: 115_000, // vision (2 attempts) + answer/council
  studySet: 175_000, // upload/poll + generation, each phase bounded
  textbook: 175_000,
  aiCredits: 15_000,
} as const;

export const API_ERROR_CODES = {
  bodyTooLarge: "request_too_large",
  routeTimeout: "route_timeout",
  clientAborted: "client_aborted",
  extractionBusy: "extraction_busy",
  extractionUserLimit: "extraction_user_limit",
  duplicateRequest: "duplicate_request",
} as const;

export type BodyReadFailure =
  | { ok: false; kind: "too_large"; maxBytes: number; bytesSeen: number }
  | { ok: false; kind: "invalid" }
  | { ok: false; kind: "aborted" };

export type BodyReadResult<T> = { ok: true; value: T; bytes: number } | BodyReadFailure;

type BodySource = {
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;
};

function declaredContentLength(headers: Headers): number | null {
  const raw = headers.get("content-length");
  if (raw === null) return null;
  // Only a plain non-negative integer is a usable fast-path hint.
  // Anything else (chunked has no header; malformed/duplicated
  // values) falls through to actual byte counting.
  if (!/^\d+$/.test(raw.trim())) return null;
  const value = Number(raw.trim());
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Read a request body counting ACTUAL bytes, aborting the stream as
 * soon as the cap is exceeded. Content-Length is only a fast-path
 * rejection when it honestly declares more than the cap; a lying,
 * absent, chunked or malformed length cannot bypass the count, and
 * a body at exactly the cap is accepted.
 *
 * Memory bound: at most maxBytes are retained. The chunk that
 * crosses the cap is discarded, not stored, and the reader is
 * cancelled so the client stops sending.
 */
export async function readBodyBytes(
  source: BodySource,
  maxBytes: number,
  idleTimeoutMs = 15_000,
): Promise<BodyReadResult<Uint8Array>> {
  const declared = declaredContentLength(source.headers);
  if (declared !== null && declared > maxBytes) {
    // Fast path only: HTTP framing means at least this many bytes
    // are coming. Cancel so we do not drain an oversized upload.
    try { await source.body?.cancel(); } catch { /* already closed */ }
    return { ok: false, kind: "too_large", maxBytes, bytesSeen: declared };
  }
  if (!source.body) return { ok: true, value: new Uint8Array(0), bytes: 0 };
  if (source.signal?.aborted) {
    try { await source.body.cancel(); } catch { /* already closed */ }
    return { ok: false, kind: "aborted" };
  }

  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => { void reader.cancel().catch(() => undefined); };
  source.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      let idleExpired = false;
      const idleTimer = setTimeout(() => {
        idleExpired = true;
        void reader.cancel().catch(() => undefined);
      }, idleTimeoutMs);
      (idleTimer as { unref?: () => void }).unref?.();
      const { done, value } = await reader.read();
      clearTimeout(idleTimer);
      if (idleExpired) throw new Error("body idle timeout");
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* already closed */ }
        return { ok: false, kind: "too_large", maxBytes, bytesSeen: total };
      }
      chunks.push(value);
    }
  } catch {
    try { await reader.cancel(); } catch { /* already closed */ }
    // A stream error mid-body is either a client abort or a broken
    // upload; both mean "no usable body", never a partial parse.
    return source.signal?.aborted
      ? { ok: false, kind: "aborted" }
      : { ok: false, kind: "invalid" };
  } finally {
    source.signal?.removeEventListener("abort", onAbort);
    try { reader.releaseLock(); } catch { /* lock already released */ }
  }
  // reader.cancel() resolves the pending read as done, so an abort
  // mid-body looks like a clean end unless checked explicitly:
  // never hand back a partial body as if it were complete.
  if (source.signal?.aborted) return { ok: false, kind: "aborted" };

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, value: bytes, bytes: total };
}

/** Bounded JSON body: streaming cap first, parse second. */
export async function readJsonBody(
  source: BodySource,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<BodyReadResult<unknown>> {
  const read = await readBodyBytes(signal ? { ...source, signal } : source, maxBytes);
  if (!read.ok) return read;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(read.value);
    return { ok: true, value: JSON.parse(text) as unknown, bytes: read.bytes };
  } catch {
    return { ok: false, kind: "invalid" };
  }
}

/**
 * Bounded multipart/form body: the raw bytes are counted while
 * streaming (cap applies to the whole multipart envelope, file
 * included), then parsed from the bounded buffer. The platform
 * formData() parser never sees an unbounded stream.
 */
export async function readFormDataBody(
  source: BodySource,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<BodyReadResult<FormData>> {
  const read = await readBodyBytes(signal ? { ...source, signal } : source, maxBytes);
  if (!read.ok) return read;
  const contentType = source.headers.get("content-type") ?? "";
  try {
    const formData = await new Response(read.value as BodyInit, {
      headers: { "content-type": contentType },
    }).formData();
    return { ok: true, value: formData, bytes: read.bytes };
  } catch {
    return { ok: false, kind: "invalid" };
  }
}

/** Honest 413 body in the existing { error, code } taxonomy. */
export function bodyTooLargeBody(message: string, maxBytes: number) {
  return { error: message, code: API_ERROR_CODES.bodyTooLarge, maxBytes };
}

/* ------------------------------------------------------------------ */
/* Deadlines + abort propagation                                       */
/* ------------------------------------------------------------------ */

export type RouteDeadline = {
  /** Fires on client disconnect OR budget expiry, whichever first. */
  signal: AbortSignal;
  budgetMs: number;
  remainingMs: () => number;
  /** True when the budget (not the client) ended the request. */
  timedOut: () => boolean;
  clientAborted: () => boolean;
  /** Provider timeout for one attempt: capped, never past budget. */
  attemptTimeoutMs: (capMs: number) => number;
  dispose: () => void;
};

/**
 * One deadline per route invocation. `signal` is passed to provider
 * fetches/SDK calls (Gemini abortSignal, Groq fetch signal) so a
 * client disconnect or budget expiry cancels upstream work instead
 * of abandoning it. Cleanup that must still run after an abort
 * (credit refunds, remote-file deletion) deliberately does NOT use
 * this signal.
 */
export function createRouteDeadline(
  clientSignal: AbortSignal | undefined,
  budgetMs: number,
): RouteDeadline {
  const controller = new AbortController();
  const startedAt = Date.now();
  let timedOut = false;
  let clientAborted = false;

  const onClientAbort = () => {
    clientAborted = true;
    if (!controller.signal.aborted) {
      controller.abort(Object.assign(new Error("client aborted"), { name: "AbortError" }));
    }
  };
  if (clientSignal?.aborted) onClientAbort();
  else clientSignal?.addEventListener("abort", onClientAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    if (!controller.signal.aborted) {
      controller.abort(Object.assign(new Error("route timeout"), { name: "TimeoutError", status: 504 }));
    }
  }, budgetMs);
  // A pending deadline must never keep the process alive on its own.
  (timer as { unref?: () => void }).unref?.();

  return {
    signal: controller.signal,
    budgetMs,
    remainingMs: () => Math.max(0, budgetMs - (Date.now() - startedAt)),
    timedOut: () => timedOut,
    clientAborted: () => clientAborted,
    attemptTimeoutMs: (capMs: number) =>
      Math.max(1, Math.min(capMs, budgetMs - (Date.now() - startedAt))),
    dispose: () => {
      clearTimeout(timer);
      clientSignal?.removeEventListener("abort", onClientAbort);
    },
  };
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error && typeof error.name === "string" ? error.name : "";
  return name === "AbortError" || name === "TimeoutError";
}

/** Throw the deadline's abort reason if it has fired. */
export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error("aborted"), { name: "AbortError" });
  }
}

/** Abortable sleep for poll loops (Gemini file processing). */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The honest timeout/abort response shape. `chargeNote` states what
 * this route charged or refunded — never a generic "no charge".
 */
export function deadlineFailureBody(
  deadline: RouteDeadline,
  chargeNote: string,
): { status: number; body: { error: string; code: string } } {
  if (deadline.clientAborted() && !deadline.timedOut()) {
    return {
      status: 499,
      body: {
        error: `That request was cancelled before it finished. ${chargeNote}`,
        code: API_ERROR_CODES.clientAborted,
      },
    };
  }
  return {
    status: 504,
    body: {
      error: `That took longer than Colosseum allows for one request, so it was stopped. ${chargeNote}`,
      code: API_ERROR_CODES.routeTimeout,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Extraction gate: semaphore + queue + per-user throttle              */
/* ------------------------------------------------------------------ */

export class ExtractionBusyError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfterSeconds: number;
  constructor(kind: "busy" | "user_limit") {
    super(kind === "busy" ? "extraction busy" : "extraction user limit");
    this.name = "ExtractionBusyError";
    this.code = kind === "busy"
      ? API_ERROR_CODES.extractionBusy
      : API_ERROR_CODES.extractionUserLimit;
    this.status = kind === "busy" ? 503 : 429;
    this.retryAfterSeconds = kind === "busy" ? 15 : 60;
  }
}

export type ExtractionGateOptions = {
  /** Concurrent extractions (each can hold a 50 MiB document). */
  maxConcurrent: number;
  /** Waiting requests beyond the running set. */
  maxQueue: number;
  /** Longest a request may wait for a slot. */
  queueTimeoutMs: number;
  /** One student's in-flight + queued extractions. */
  maxPerUserInFlight: number;
  /** One student's extraction starts per window (free-route throttle). */
  maxPerUserPerWindow: number;
  windowMs: number;
  now?: () => number;
};

/**
 * Bounds aggregate extraction resources on this instance: at most
 * `maxConcurrent` documents are downloaded/extracted at once (each
 * up to 50 MiB, so worst-case document memory is
 * maxConcurrent x 50 MiB plus extraction working set), the queue is
 * finite with a wait deadline, and one student cannot monopolise
 * the gate or hammer the free route. Extraction itself is
 * synchronous CPU work (Stage 6 owns a worker); this gate bounds
 * how much of it is admitted, it does not parallelise the parse.
 */
export class ExtractionGate {
  private running = 0;
  private queue: Array<{
    userId: string;
    resolve: (release: () => void) => void;
    reject: (error: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
    onAbort?: () => void;
    signal?: AbortSignal;
  }> = [];
  private perUserInFlight = new Map<string, number>();
  private perUserStarts = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(private readonly options: ExtractionGateOptions) {
    this.now = options.now ?? Date.now;
  }

  get stats() {
    return { running: this.running, queued: this.queue.length };
  }

  /**
   * Acquire a slot or throw ExtractionBusyError (503 queue full /
   * queue timeout, 429 per-user limit). Returns an idempotent
   * release function; always call it in a finally block.
   */
  async acquire(
    userId: string,
    signal?: AbortSignal,
    options: { throttle?: boolean } = {},
  ): Promise<() => void> {
    throwIfAborted(signal ?? new AbortController().signal);
    const inFlight = this.perUserInFlight.get(userId) ?? 0;
    if (inFlight >= this.options.maxPerUserInFlight) {
      throw new ExtractionBusyError("user_limit");
    }
    // The hourly window throttle applies only to the free
    // extraction route; generation routes are already bounded by
    // document credits (12/hour) and must not double-count a batch
    // conversion + generation against the same window.
    if (options.throttle) {
      const now = this.now();
      const starts = (this.perUserStarts.get(userId) ?? [])
        .filter((at) => now - at < this.options.windowMs);
      if (starts.length >= this.options.maxPerUserPerWindow) {
        this.perUserStarts.set(userId, starts);
        throw new ExtractionBusyError("user_limit");
      }
      starts.push(now);
      this.perUserStarts.set(userId, starts);
    }
    this.perUserInFlight.set(userId, inFlight + 1);

    const release = () => {
      const current = this.perUserInFlight.get(userId) ?? 1;
      if (current <= 1) this.perUserInFlight.delete(userId);
      else this.perUserInFlight.set(userId, current - 1);
      this.running = Math.max(0, this.running - 1);
      this.pump();
    };
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      release();
    };

    if (this.running < this.options.maxConcurrent && this.queue.length === 0) {
      this.running += 1;
      return releaseOnce;
    }
    if (this.queue.length >= this.options.maxQueue) {
      // Undo the admission accounting: this request never ran.
      const current = this.perUserInFlight.get(userId) ?? 1;
      if (current <= 1) this.perUserInFlight.delete(userId);
      else this.perUserInFlight.set(userId, current - 1);
      throw new ExtractionBusyError("busy");
    }
    return new Promise<() => void>((resolve, reject) => {
      const entry: (typeof this.queue)[number] = {
        userId,
        resolve,
        reject,
        signal,
        timer: setTimeout(() => {
          this.removeFromQueue(entry);
          const current = this.perUserInFlight.get(userId) ?? 1;
          if (current <= 1) this.perUserInFlight.delete(userId);
          else this.perUserInFlight.set(userId, current - 1);
          reject(new ExtractionBusyError("busy"));
        }, this.options.queueTimeoutMs),
      };
      // Deliberately ref'd: a queued waiter must time out even if
      // nothing else holds the event loop (Node 20 test runner).
      entry.onAbort = () => {
        this.removeFromQueue(entry);
        clearTimeout(entry.timer);
        const current = this.perUserInFlight.get(userId) ?? 1;
        if (current <= 1) this.perUserInFlight.delete(userId);
        else this.perUserInFlight.set(userId, current - 1);
        reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
      };
      signal?.addEventListener("abort", entry.onAbort, { once: true });
      // Stash the release on the entry via resolve wrapping in pump.
      (entry as { releaseOnce?: () => void }).releaseOnce = releaseOnce;
      this.queue.push(entry);
    });
  }

  private removeFromQueue(entry: (typeof this.queue)[number]) {
    const index = this.queue.indexOf(entry);
    if (index >= 0) this.queue.splice(index, 1);
  }

  private pump() {
    while (this.running < this.options.maxConcurrent && this.queue.length > 0) {
      const entry = this.queue.shift() as (typeof this.queue)[number] & {
        releaseOnce?: () => void;
      };
      clearTimeout(entry.timer);
      if (entry.onAbort && entry.signal) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      this.running += 1;
      entry.resolve(entry.releaseOnce as () => void);
    }
  }
}

/**
 * The process-wide gate for document extraction. 2 concurrent
 * 50 MiB documents bound document memory at ~100 MiB plus working
 * set on the free-tier instance; 8 queued with a 15s wait; one
 * student holds at most 2 slots (batch conversion is sequential
 * per document in the client) and starts at most 60 extractions an
 * hour — five times the 12 document credits/hour generation quota,
 * so honest batch conversion is never throttled, scripted hammering
 * of the free route is.
 */
const gateGlobal = globalThis as typeof globalThis & {
  __colosseumExtractionGate?: ExtractionGate;
};
export function documentExtractionGate(): ExtractionGate {
  gateGlobal.__colosseumExtractionGate ??= new ExtractionGate({
    maxConcurrent: 2,
    maxQueue: 8,
    queueTimeoutMs: 15_000,
    maxPerUserInFlight: 2,
    maxPerUserPerWindow: 60,
    windowMs: 60 * 60 * 1000,
  });
  return gateGlobal.__colosseumExtractionGate;
}

const resourceGlobal = globalThis as typeof globalThis & {
  __colosseumGenerationGate?: ExtractionGate;
  __colosseumTranscriptGate?: ExtractionGate;
  __colosseumProviderGate?: ExtractionGate;
};
/** Held download-through-provider: bounds retained 50 MiB buffers. */
export function documentGenerationGate(): ExtractionGate {
  resourceGlobal.__colosseumGenerationGate ??= new ExtractionGate({
    maxConcurrent: 2, maxQueue: 4, queueTimeoutMs: 20_000,
    maxPerUserInFlight: 1, maxPerUserPerWindow: 60, windowMs: 60 * 60 * 1000,
  });
  return resourceGlobal.__colosseumGenerationGate;
}
/** Transcript parse/provider work, incl. free local CSV parsing. */
export function transcriptGate(): ExtractionGate {
  resourceGlobal.__colosseumTranscriptGate ??= new ExtractionGate({
    maxConcurrent: 2, maxQueue: 4, queueTimeoutMs: 15_000,
    maxPerUserInFlight: 1, maxPerUserPerWindow: 30, windowMs: 60 * 60 * 1000,
  });
  return resourceGlobal.__colosseumTranscriptGate;
}
/** Aggregate provider concurrency (single instance, stated plainly). */
export function providerGate(): ExtractionGate {
  resourceGlobal.__colosseumProviderGate ??= new ExtractionGate({
    maxConcurrent: 6, maxQueue: 12, queueTimeoutMs: 20_000,
    maxPerUserInFlight: 6, maxPerUserPerWindow: 10_000, windowMs: 60 * 60 * 1000,
  });
  return resourceGlobal.__colosseumProviderGate;
}

export function extractionBusyBody(error: ExtractionBusyError) {
  return {
    error: error.status === 429
      ? "You have several document conversions running already. Wait for one to finish, then try again — no credits were charged."
      : "Document conversion is busy right now. Please try again in a few seconds — no credits were charged.",
    code: error.code,
  };
}

/* ------------------------------------------------------------------ */
/* Idempotency guard (in-memory fallback, single instance)           */
/* ------------------------------------------------------------------ */

export type IdempotencyClaim =
  | { state: "claimed"; settle: (delivered: boolean) => void }
  | { state: "duplicate_in_flight" }
  | { state: "duplicate_completed" }
  | { state: "no_key" };

/**
 * Stops a duplicate submission (double-click, client retry reusing
 * the same Idempotency-Key) from charging twice on this instance.
 * A claim that fails before delivery is released so an honest retry
 * can run; a delivered claim is remembered for the window so a
 * replay is refused with 409 instead of a second charge. The
 * response body is never cached (it may contain document markdown).
 *
 * NOT durable by itself: a restart, a second instance, or a retry
 * after the window can still double-charge. Routes claim durably
 * via claimDurableIdempotency (0029) and use this guard only when
 * that migration has not been applied yet.
 */
export class IdempotencyGuard {
  private entries = new Map<string, { state: "in_flight" | "completed"; expiresAt: number }>();
  private readonly now: () => number;

  constructor(
    private readonly windowMs = 10 * 60 * 1000,
    now: () => number = Date.now,
  ) {
    this.now = now;
  }

  claim(scope: string, userId: string, key: string | null | undefined): IdempotencyClaim {
    if (!key || !/^[A-Za-z0-9._-]{8,128}$/.test(key)) return { state: "no_key" };
    const id = `${scope}\n${userId}\n${key}`;
    const now = this.now();
    // Opportunistic sweep so the map cannot grow unboundedly.
    if (this.entries.size > 512) {
      for (const [entryId, entry] of this.entries) {
        if (entry.expiresAt <= now) this.entries.delete(entryId);
      }
    }
    const existing = this.entries.get(id);
    if (existing && existing.expiresAt > now) {
      return existing.state === "in_flight"
        ? { state: "duplicate_in_flight" }
        : { state: "duplicate_completed" };
    }
    this.entries.set(id, { state: "in_flight", expiresAt: now + this.windowMs });
    let settled = false;
    return {
      state: "claimed",
      settle: (delivered: boolean) => {
        if (settled) return;
        settled = true;
        if (delivered) {
          this.entries.set(id, { state: "completed", expiresAt: this.now() + this.windowMs });
        } else {
          this.entries.delete(id);
        }
      },
    };
  }
}

const guardGlobal = globalThis as typeof globalThis & {
  __colosseumIdempotencyGuard?: IdempotencyGuard;
};
export function generationIdempotencyGuard(): IdempotencyGuard {
  guardGlobal.__colosseumIdempotencyGuard ??= new IdempotencyGuard();
  return guardGlobal.__colosseumIdempotencyGuard;
}

export function duplicateRequestBody(state: "duplicate_in_flight" | "duplicate_completed") {
  return {
    error: state === "duplicate_in_flight"
      ? "That exact request is already running. Wait for it to finish instead of sending it again — you have not been charged twice."
      : "That exact request already finished. Send a new request if you want another result — you have not been charged twice.",
    code: API_ERROR_CODES.duplicateRequest,
  };
}
