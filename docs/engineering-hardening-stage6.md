# Engineering hardening — Stage 6: document processing budgets

Preview only until Archilles merges. Base: main `8f2b4c3` (Stage 5).
No migration, no environment variables, no manual steps before merge.
Migration 0028 remains reserved for durable idempotency.

## Confirmed gaps fixed

1. **Declared zip sizes were trusted.** Per-entry/total/ratio checks read
   the central directory; actual inflated size was capped only at
   64 MB per entry, with no aggregate across parts and no check that
   actual == declared. A lying header could inflate far past its
   declared size, repeatedly, part after part.
2. **No aggregate extraction budget.** XML node cap was per part;
   XLSX built an unbounded cell grid and shared-string table before
   truncation caps applied; PPTX/XLSX built unbounded markdown then
   sliced 150k; warnings accumulated unbounded.
3. **PDF markdown uncapped** past the 150k client schema (silently
   dropped by workspace validation), decompressed total checked
   after allocation, crafted `/Count` inflated sizing, hex-string
   decode could overflow the stack, two whole-file string copies.
4. **Photo dimensions trusted from the client** (20,000×20,000
   claimable) — a decompression-bomb shape charged before checking.
5. **Offline document store loaded every blob** to list, plan
   evictions, pin/touch, or clear an account.

## What shipped

- `ExtractionBudget` (`src/lib/extraction-budget-server.ts`): one
  aggregate budget per extraction — 20s wall time (cooperative
  checks between parts/streams/slides/sheets/token batches),
  96 MB actual inflated bytes, 1.2M XML nodes, 32M text chars.
  Refusals are honest, student-readable, and pre-charge
  (document-markdown is free; generation refuses before credits).
- Zip verification: single-disk EOCD/central-directory consistency,
  duplicate/traversal/absolute part names refused, local-header name
  must match central directory, entry data bounds checked, inflate
  capped at declared+1, **actual size must equal declared and CRC-32
  must match**, aggregate budget charged per part, decoded parts
  cached so re-reads don't re-inflate.
- XML: aggregate node budget, depth cap kept, attribute count cap,
  DOCTYPE/ENTITY refusal kept (billion-laughs), only predefined +
  numeric entities decoded.
- PPTX/XLSX accumulation bounded before caps: markdown building
  stops past the 150k storage cap with a warning, table rows/cols
  capped, XLSX grid retains only the shown 500×30 window (max
  row/col still tracked for honest truncation notes), shared
  strings capped, cell text truncated, merges counted not stored.
- PDF: aggregate 32 MB decompressed budget checked before retaining
  each stream, stream/line/page-count caps, markdown capped at
  150k with warning, chunked hex decode, one shared latin1 view,
  token-stack cap, budget time checks in the tokenizer.
- Photo: actual dimensions parsed from PNG IHDR / JPEG SOF / WebP
  headers, 12,000px / 36MP caps, claim must match header (or its
  rotation), all before charging.
- Offline store DB v2: metadata in its own IndexedDB store;
  list/plan/pin/touch/clear read metadata/keys only (per-account
  key range), blobs read by exact key on open. One-time v1→v2
  migration copies metadata out of existing records.

## Evidence

- Adversarial fixtures generated in-test
  (`src/lib/document-hardening.test.ts`): lying zip header, CRC/size
  mismatch, duplicate + traversal parts, aggregate budget across
  parts, billion-laughs, deep nesting, 5,000-row XLSX window,
  PDF stream bomb + crafted page count, photo header bomb/lie,
  offline blob-loading source pin.
- Full gates run before PR: lint, typecheck, full test suite,
  agent evals, production build, CI `verify`.

## Remaining / honest limits

- Extraction is still synchronous CPU on the request thread inside
  the Stage 3 gate (2 concurrent). A single inflate is capped, and
  time checks are cooperative; a worker thread remains future work,
  not claimed here.
- Real lecturer PPTX/XLSX/photo live proof is still owed from real
  use; fixtures prove refusal behaviour, not lecturer-file fidelity.
- Offline DB v2 migration is unproven on a real device with v1
  pinned documents until Archilles opens the app post-merge.
- Stages remaining: 7 frontend/ops; durable idempotency (0028).
