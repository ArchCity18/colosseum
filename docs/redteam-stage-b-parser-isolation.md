# Red-team Stage B — parser worker isolation

Finding (swarm #3/#7): PDF/PPTX/XLSX/transcript parsers ran
synchronously on the Node event loop. The cooperative
ExtractionBudget cannot interrupt a regex/inflate/XML loop, and
retained extraction copies could reach several hundred MiB.

## What changed

- Every document/transcript parse runs in a one-shot
  `child_process fork` worker (`src/lib/parser-isolation-server.ts`,
  entry `src/lib/parser-worker-entry.ts`): hard wall-clock timeout
  with `worker.terminate()`, 128 MiB old-generation heap cap (--max-old-space-size),
  abort/deadline terminates immediately.
- No in-process fallback: worker missing/killed/OOM refuses
  honestly and pre-charge (413 split-it / 503 converter
  unavailable), never silently parsing on the request thread.
- Worker compiled at build time by
  `scripts/build-parser-worker.mjs` (project TypeScript, no new
  dependency) into `.next/parser-worker/`; `npm run build` runs
  it after `next build`. Dev/tests run the TS entry via tsx.
- Aggregate budgets lowered for Render free tier (~512 MiB, gate
  allows 2 concurrent workers): 15 s, 48 MiB actual inflated,
  600k XML nodes, 8M retained text chars per document.
- Routes wired: `/api/document-markdown` (PDF+Office),
  generation Office extraction (study-set/textbook via
  `generationSource`, now async), `/api/academic-extract` local
  transcript parsing. PDF page sizing in generation routes remains
  a bounded header scan on the request thread (no inflate).
- Worker receives only bytes/text + budget limits — no
  credentials or Supabase client cross the thread boundary.

## Honest limits

- Worker threads share the process: heap cap (--max-old-space-size) + terminate bound
  CPU/memory, but a native crash could still take the instance;
  parsers are pure JS + zlib, no native addons.
- One worker spawn per parse adds tens of ms; acceptable against
  multi-second extractions, stated plainly.
- Render free tier CPU is shared/throttled; timeouts are
  wall-clock, so a slow instance may refuse large documents that
  a bigger plan would convert. Refusal copy says split the file.
- Live proof owed post-merge: one real PPTX/XLSX/PDF conversion
  and one transcript CSV on the deployed build (worker file
  present in the Render image).
