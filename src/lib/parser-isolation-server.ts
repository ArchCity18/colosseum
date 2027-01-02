import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import type { ParserTask } from "./parser-worker-entry";
import type { PdfExtraction } from "./pdf-markdown-server";
import type { OfficeExtraction } from "./office-markdown-server";
import { OfficeFormatError } from "./office-markdown-server";
import { DocumentBudgetError, type ExtractionBudgetLimits } from "./extraction-budget-server";
import type { ParsedTranscriptRow } from "./transcript-parse";

/**
 * Killable parser isolation (red-team Stage B).
 *
 * Synchronous parsers on the event loop were the confirmed
 * architecture flaw: the cooperative ExtractionBudget cannot
 * interrupt a regex/inflate/XML loop, so one crafted document
 * could stall every student on the instance. Every document and
 * transcript parse now runs in a one-shot worker thread:
 *
 * - hard wall-clock timeout -> worker.terminate() (actually kills
 *   CPU work, unlike a cooperative check);
 * - resourceLimits heap cap -> a memory balloon dies in the
 *   worker, not the server;
 * - client abort / route deadline -> terminate immediately;
 * - NO in-process fallback. If the worker cannot start or is
 *   killed, the refusal is honest and pre-charge; silently
 *   parsing on the request thread would reopen the hole.
 *
 * Render free tier is one small instance (~512 MiB): the heap cap
 * is sized so the extraction gate's 2 concurrent workers plus the
 * main process stay inside it, and Stage B lowered the aggregate
 * extraction budgets to match (see extraction-budget-server).
 */
export const PARSER_WORKER_LIMITS = {
  /** Hard heap cap per parser worker. */
  maxOldGenerationSizeMb: 128,
  maxYoungGenerationSizeMb: 16,
  /** Default hard timeout when the caller gives none. */
  defaultTimeoutMs: 20_000,
} as const;

export class ParserIsolationError extends Error {
  readonly code: "parser_timeout" | "parser_unavailable" | "parser_aborted";
  readonly userMessage: string;
  readonly status: number;
  constructor(code: ParserIsolationError["code"], userMessage: string, status: number) {
    super(userMessage);
    this.code = code;
    this.userMessage = userMessage;
    this.status = status;
  }
}

const TIMEOUT_MESSAGE =
  "Converting that document took too long, so Colosseum stopped it safely. Split it into smaller files and try again — no credits were charged.";
const UNAVAILABLE_MESSAGE =
  "Colosseum’s document converter is temporarily unavailable. Try again in a moment — no credits were charged.";
const TOO_BIG_MESSAGE =
  "That document is too large or complex for Colosseum to convert safely. Split it into smaller files and try again — no credits were charged.";

function workerPath(): string {
  const override = process.env.PARSER_WORKER_PATH;
  if (override) return override;
  const built = path.resolve(".next", "parser-worker", "parser-worker-entry.js");
  if (process.env.NODE_ENV === "production") return built;
  // Dev/test: run the TypeScript entry through tsx (devDependency,
  // present wherever tests run). Production always has the built
  // file from `npm run build`; if it is missing we refuse honestly
  // rather than parse in-process.
  return path.resolve("src", "lib", "parser-worker-entry.ts");
}

type WorkerReply =
  | { ok: true; result: unknown }
  | { ok: false; error: { name: string; message: string; userMessage?: string; code?: string } };

export async function runParserTask<T>(
  task: ParserTask,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T> {

  const timeoutMs = Math.max(250, options.timeoutMs ?? PARSER_WORKER_LIMITS.defaultTimeoutMs);
  return new Promise<T>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new ParserIsolationError("parser_aborted", UNAVAILABLE_MESSAGE, 499));
      return;
    }
    const entry = workerPath();
    let worker: ChildProcess;
    try {
      // Forked child process, not a worker thread: Turbopack tries
      // to bundle `new Worker(...)` as a web worker and fails the
      // build, and a process boundary is stronger isolation anyway.
      // Heap is capped with --max-old-space-size; timeout/abort
      // SIGKILLs the child. Advanced IPC serialization carries the
      // document ArrayBuffer without a base64 copy.
      worker = fork(entry, [], {
        execArgv: [
          `--max-old-space-size=${PARSER_WORKER_LIMITS.maxOldGenerationSizeMb}`,
          ...(entry.endsWith(".ts") ? ["--import", "tsx"] : []),
        ],
        serialization: "advanced",
        silent: true,
      });
    } catch {
      reject(new ParserIsolationError("parser_unavailable", UNAVAILABLE_MESSAGE, 503));
      return;
    }
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      worker.kill("SIGKILL");
      fn();
    };
    const onAbort = () =>
      finish(() => reject(new ParserIsolationError("parser_aborted", UNAVAILABLE_MESSAGE, 499)));
    const timer = setTimeout(
      () => finish(() => reject(new ParserIsolationError("parser_timeout", TIMEOUT_MESSAGE, 413))),
      timeoutMs,
    );
    options.signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (reply: WorkerReply) => {
      finish(() => {
        if (reply.ok) {
          resolve(reply.result as T);
        } else if (reply.error.name === "DocumentBudgetError" || reply.error.code === "document_budget_exceeded") {
          reject(new DocumentBudgetError(reply.error.userMessage ?? reply.error.message));
        } else if (reply.error.name === "OfficeFormatError") {
          reject(new OfficeFormatError(reply.error.userMessage ?? reply.error.message));
        } else {
          reject(new Error(reply.error.message));
        }
      });
    });
    let stderr = "";
    worker.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2_000); });
    worker.once("error", (error: Error) => {
      // Heap-cap OOM and worker crashes land here. A memory balloon
      // is the document's fault (413, split it); anything else is
      // converter unavailability (503). Neither falls back in-process.
      const oom = /heap|memory|allocation/i.test(error.message + stderr);
      finish(() =>
        reject(
          oom
            ? new ParserIsolationError("parser_timeout", TOO_BIG_MESSAGE, 413)
            : new ParserIsolationError("parser_unavailable", UNAVAILABLE_MESSAGE, 503),
        ),
      );
    });
    worker.once("exit", (code) => {
      if (code !== 0) {
        const oom = /heap|memory|allocation/i.test(stderr);
        finish(() =>
          reject(
            oom
              ? new ParserIsolationError("parser_timeout", TOO_BIG_MESSAGE, 413)
              : new ParserIsolationError("parser_unavailable", UNAVAILABLE_MESSAGE, 503),
          ),
        );
      }
    });
    worker.send(task, (error) => {
      if (error) {
        finish(() => reject(new ParserIsolationError("parser_unavailable", UNAVAILABLE_MESSAGE, 503)));
      }
    });
  });
}

export function extractPdfMarkdownIsolated(
  bytes: Uint8Array,
  options: { now?: string; budget?: Partial<ExtractionBudgetLimits>; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<PdfExtraction> {
  const copy = bytes.slice();
  return runParserTask<PdfExtraction>(
    { kind: "pdf", bytes: copy.buffer as ArrayBuffer, now: options.now, budget: options.budget },
    options,
  );
}

export function extractOfficeMarkdownIsolated(
  kind: "pptx" | "xlsx",
  bytes: Uint8Array,
  options: { now?: string; budget?: Partial<ExtractionBudgetLimits>; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<OfficeExtraction> {
  const copy = bytes.slice();
  return runParserTask<OfficeExtraction>(
    { kind, bytes: copy.buffer as ArrayBuffer, now: options.now, budget: options.budget },
    options,
  );
}

export function parseTranscriptTextIsolated(
  text: string,
  defaultTerm: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ParsedTranscriptRow[]> {
  return runParserTask<ParsedTranscriptRow[]>(
    { kind: "transcript", text, defaultTerm },
    { timeoutMs: options.timeoutMs ?? 5_000, signal: options.signal },
  );
}
