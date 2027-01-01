---
name: document-processing-security
description: PDF/PPTX/XLSX/photo processing, ZIP/XML security, decompression bombs, file validation and resource limits for Colosseum. Use for document pipeline changes.
---

# Document Processing Security — Colosseum

## Ground truth
- Convert once to canonical markdown, original retained as evidence, student can view/edit/correct/download. Digital PDF extracted server-side with node:zlib, no AI credit, never leaves the server; PPTX/XLSX are zip-of-XML parsed server-side, no new dependency, macros never run, macro-enabled types rejected.
- Photos compressed on-device, Gemini vision OCR once, council reads markdown text only with consent; low-confidence extraction gated instead of teaching from a misread.
- Quality gate (length, confidence, garble ratio) falls back to the Gemini PDF route for PDFs and refuses before charging for weak Office markdown. Office originals never uploaded to any model.
- 2D material becomes native structure: netlist, data table, Mermaid edge list, coordinates + LaTeX, markdown table.

## Rules
1. Validate in layers: extension + MIME + magic bytes in browser, then server opens the container and checks required parts (`[Content_Types].xml`, `ppt/presentation.xml`, `xl/workbook.xml`).
2. Zip-bomb guards before inflating: entry count, per-entry and total uncompressed size, compression ratio, nesting depth; stream with caps, never unbounded arrayBuffer on untrusted size. Declared sizes are never trusted: inflate capped at declared+1, actual size must equal declared, CRC-32 must match, duplicate/traversal part names refused (Stage 6).
2b. One aggregate ExtractionBudget per extraction (actual inflated bytes, XML nodes, text chars, wall time) across all parts/streams/slides/sheets; accumulation (grid, markdown, warnings) bounded before truncation caps, not sliced after. Budget refusals are pre-charge and student-readable. Photo dimensions come from the file header with a pixel cap, verified before charging. Offline document metadata lives apart from blobs; list/plan/clear never load blobs.
3. XML parsing entity-safe: no external entities, no DTD fetching, no external link resolution; cap element count and text length.
4. Resource limits: file size (50 MB batch rule), slide/sheet/row/column caps with explicit truncation notes, concurrent processing bounded, timeouts per document.
5. Malformed input fails honestly with a student-readable reason; partial extraction is labelled, never silent.
6. Embedded images/charts/SmartArt become placeholders with alt text and warnings — no silent loss, no OCR claim v1 does not make.
7. Privacy routing pinned by tests: no Groq/Qwen call in extraction/generation routes.

## Verify
Generated fixtures for slides/notes/tables, sheets/formulas/merged/dates, plus malformed, macro, wrong-magic, XXE and zip-bomb rejection tests. Real lecturer files are the live proof.
