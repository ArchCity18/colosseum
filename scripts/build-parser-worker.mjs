/**
 * Compile the parser worker (red-team Stage B) into
 * .next/parser-worker/ as plain CommonJS the production server can
 * spawn with worker_threads. Runs after `next build` (which owns
 * .next); the worker entry and its self-contained parser subset
 * (pdf/office/transcript/budget/markdown) compile with the
 * project's own TypeScript — no new dependency, no bundler.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
if (!existsSync(tsc)) {
  console.error("build-parser-worker: typescript not installed; run npm ci first.");
  process.exit(1);
}
execFileSync(
  process.execPath,
  [
    tsc,
    "src/lib/parser-worker-entry.ts",
    "--outDir", ".next/parser-worker",
    "--rootDir", "src/lib",
    "--module", "commonjs",
    "--target", "ES2022",
    "--moduleResolution", "node",
    "--esModuleInterop",
    "--skipLibCheck",
    "--sourceMap", "false",
    "--declaration", "false",
  ],
  { cwd: root, stdio: "inherit" },
);
const entry = path.join(root, ".next", "parser-worker", "parser-worker-entry.js");
if (!existsSync(entry)) {
  console.error(`build-parser-worker: expected ${entry} after compile.`);
  process.exit(1);
}
console.log("build-parser-worker: .next/parser-worker/parser-worker-entry.js ready");
