import { parentPort } from "node:worker_threads";
import { extractPdfMarkdown } from "./pdf-markdown-server";
import { extractOfficeMarkdown, OfficeFormatError } from "./office-markdown-server";
import { DocumentBudgetError, ExtractionBudget, type ExtractionBudgetLimits } from "./extraction-budget-server";
import { parseTranscriptText } from "./transcript-parse";

/**
 * Parser worker entry (red-team Stage B).
 *
 * This file is compiled separately at build time
 * (scripts/build-parser-worker.mjs -> .next/parser-worker/) and run
 * in a killable worker thread with a hard heap cap. Hostile
 * PDF/PPTX/XLSX/transcript bytes are parsed here, never on the
 * request/event-loop thread: a parser that hangs, loops in regex,
 * or balloons memory can be terminated by the parent without
 * taking the whole Render instance with it.
 *
 * The worker receives only the document bytes/text and budget
 * limits — no credentials, no Supabase client, no environment
 * secrets are passed in the message.
 */
export type ParserTask =
  | { kind: "pdf"; bytes: ArrayBuffer; now?: string; budget?: Partial<ExtractionBudgetLimits> }
  | { kind: "pptx" | "xlsx"; bytes: ArrayBuffer; now?: string; budget?: Partial<ExtractionBudgetLimits> }
  | { kind: "transcript"; text: string; defaultTerm: string };

function run(task: ParserTask): unknown {
  switch (task.kind) {
    case "pdf":
      return extractPdfMarkdown(new Uint8Array(task.bytes), task.now, new ExtractionBudget(task.budget));
    case "pptx":
    case "xlsx":
      return extractOfficeMarkdown(task.kind, new Uint8Array(task.bytes), task.now, new ExtractionBudget(task.budget));
    case "transcript":
      return parseTranscriptText(task.text, task.defaultTerm);
  }
}

function handle(task: ParserTask, reply: (message: unknown) => void): void {
  try {
    reply({ ok: true, result: run(task) });
  } catch (error) {
    const e = error as { name?: string; message?: string; userMessage?: string; code?: string };
    reply({
      ok: false,
      error: {
        name: error instanceof DocumentBudgetError ? "DocumentBudgetError" : error instanceof OfficeFormatError ? "OfficeFormatError" : e?.name ?? "Error",
        message: e?.message ?? "Parser failed.",
        userMessage: e?.userMessage,
        code: e?.code,
      },
    });
  }
}

// Forked child process (production) or worker thread (tests).
if (typeof process.send === "function") {
  process.on("message", (task: ParserTask) => handle(task, (m) => process.send?.(m)));
} else {
  parentPort?.on("message", (task: ParserTask) => handle(task, (m) => parentPort?.postMessage(m)));
}
