import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  parseTranscriptTextIsolated,
  ParserIsolationError,
  runParserTask,
  PARSER_WORKER_LIMITS,
} from "./parser-isolation-server";
import { EXTRACTION_BUDGET_LIMITS } from "./extraction-budget-server";

test("transcript parsing runs in the worker and returns rows", async () => {
  const rows = await parseTranscriptTextIsolated(
    "Fall 2026, BIO204, Cell Biology, 3, A, 4.0",
    "Current term",
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].code, "BIO204");
});

test("a hanging parser is killed at the hard timeout, honestly", async () => {
  const hang = path.join(tmpdir(), `parser-hang-${process.pid}.cjs`);
  writeFileSync(hang, "process.on('message', () => { for (;;) {} });");
  process.env.PARSER_WORKER_PATH = hang;
  try {
    const started = Date.now();
    await assert.rejects(
      runParserTask({ kind: "transcript", text: "x", defaultTerm: "T" }, { timeoutMs: 500 }),
      (error: unknown) =>
        error instanceof ParserIsolationError && error.code === "parser_timeout" && /no credits were charged/.test(error.userMessage),
    );
    assert.ok(Date.now() - started < 5_000, "worker was terminated, not awaited");
  } finally {
    delete process.env.PARSER_WORKER_PATH;
  }
});

test("abort terminates the worker; missing worker refuses, never in-process", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    parseTranscriptTextIsolated("x", "T", { signal: controller.signal }),
    (error: unknown) => error instanceof ParserIsolationError && error.code === "parser_aborted",
  );
  process.env.PARSER_WORKER_PATH = path.join(tmpdir(), "parser-worker-does-not-exist.cjs");
  try {
    await assert.rejects(
      parseTranscriptTextIsolated("Fall 2026, BIO204, Cell Biology, 3, A, 4.0", "T"),
      (error: unknown) => error instanceof ParserIsolationError && error.code === "parser_unavailable",
    );
  } finally {
    delete process.env.PARSER_WORKER_PATH;
  }
});

test("budgets sized for Render free tier; heap cap pinned", () => {
  assert.equal(PARSER_WORKER_LIMITS.maxOldGenerationSizeMb, 128);
  assert.ok(EXTRACTION_BUDGET_LIMITS.maxInflatedBytes <= 48 * 1024 * 1024);
  assert.ok(EXTRACTION_BUDGET_LIMITS.maxTextChars <= 8 * 1024 * 1024);
  assert.ok(EXTRACTION_BUDGET_LIMITS.maxXmlNodes <= 600_000);
  assert.ok(EXTRACTION_BUDGET_LIMITS.maxMs <= 15_000);
});

test("routes never parse synchronously on the request thread", () => {
  for (const route of ["document-markdown", "academic-extract", "study-set", "textbook"]) {
    const source = readFileSync(new URL(`../app/api/${route}/route.ts`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /extractPdfMarkdown\(|extractOfficeMarkdown\(|parseTranscriptText\(/, route);
  }
  const generation = readFileSync(new URL("./document-generation-server.ts", import.meta.url), "utf8");
  assert.match(generation, /extractOfficeMarkdownIsolated/);
  const build = readFileSync(new URL("../../scripts/build-parser-worker.mjs", import.meta.url), "utf8");
  assert.match(build, /parser-worker-entry/);
});
