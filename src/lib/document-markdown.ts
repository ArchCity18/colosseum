/**
 * Document-to-markdown pipeline: the pure layer.
 *
 * First-principles design (the "idiot index" argument): a photo or PDF
 * page is an expensive, opaque way to hand text to a model. Every
 * follow-up question re-pays the image/PDF token cost, the student
 * cannot see or correct what the model "read", and a council of models
 * would each need the image (widening the privacy boundary). So we
 * convert ONCE to canonical markdown — plain text the student can
 * view, edit and correct — and every later step (assistant, council,
 * flashcards, quizzes, textbook) consumes that markdown.
 *
 * 2D material (circuits, graphs, flowcharts, tables, geometry) is not
 * flattened into prose: it is extracted into its native structure
 * (netlist, data table, Mermaid edge list, coordinates + LaTeX,
 * markdown table) inside a fenced structured block in the markdown,
 * with a confidence score. Low confidence warns and offers re-send
 * instead of silently teaching from a misread diagram. The original
 * PDF/photo thumbnail is always retained; markdown never replaces it.
 *
 * This module is pure (no Node, no DOM) so the browser, the API
 * routes and the tests all share one definition of quality, token
 * estimates and privacy routing.
 */

export const DOCUMENT_KINDS = [
  "text",
  "handwriting",
  "circuit",
  "graph",
  "flowchart",
  "table",
  "geometry",
  "equation",
  "mixed",
] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export function isDocumentKind(value: unknown): value is DocumentKind {
  return typeof value === "string" && (DOCUMENT_KINDS as readonly string[]).includes(value);
}

/** Canonical markdown stored per document (in synced documentMeta). */
export type DocumentMarkdown = {
  markdown: string;
  source: "digital-pdf" | "pptx" | "xlsx" | "photo" | "edited";
  kind: DocumentKind;
  /** 0..1 extraction confidence; edited markdown keeps the last score. */
  confidence: number;
  /** Estimated tokens to send this markdown to a model. */
  tokenEstimate: number;
  /** Estimated tokens the original PDF/photo route would cost. */
  sourceTokenEstimate: number;
  pages?: number;
  /** Slides/sheets for Office documents (pages mirrors it for sizing). */
  units?: number;
  unitKind?: "page" | "slide" | "sheet";
  /** Honest extraction warnings (truncation, placeholders, merges). */
  warnings?: string[];
  updatedAt: string;
};

/** Hard cap so one document cannot crowd out the synced section/localStorage. */
export const MAX_DOCUMENT_MARKDOWN_CHARS = 150_000;
/** Photo OCR markdown cap (one page/photo, not a whole textbook). */
export const MAX_PHOTO_MARKDOWN_CHARS = 20_000;

/**
 * Token estimates are labelled estimates everywhere they are shown.
 * Text: ~4 chars/token for English prose is the standard rule of
 * thumb; code/LaTeX tokenises denser, so we blend in a word-based
 * floor. Image/PDF: Gemini bills media in 768px tiles at ~258 tokens
 * per tile (a PDF page counts as one tile-sized image at default
 * resolution), which is the comparison that matters for the student:
 * markdown is paid once and reused; the image route re-pays per ask.
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const byChars = text.length / 4;
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(Math.max(byChars, words * 1.3)));
}

export function estimateImageTokens(width: number, height: number): number {
  if (!(width > 0) || !(height > 0)) return 258;
  const tiles = Math.ceil(width / 768) * Math.ceil(height / 768);
  return Math.max(1, tiles) * 258;
}

export function estimatePdfTokens(pages: number): number {
  return Math.max(1, Math.round(pages) || 1) * 258;
}

export type TokenComparison = {
  markdownTokens: number;
  sourceTokens: number;
  /** e.g. 0.42 = markdown costs 42% of the source route per ask. */
  ratio: number;
  savedPerAsk: number;
  summary: string;
};

export function tokenComparison(markdown: string, sourceTokens: number): TokenComparison {
  const markdownTokens = estimateTextTokens(markdown);
  const ratio = sourceTokens > 0 ? markdownTokens / sourceTokens : 1;
  const savedPerAsk = Math.max(0, sourceTokens - markdownTokens);
  const summary =
    savedPerAsk > 0
      ? `Markdown ≈ ${markdownTokens.toLocaleString()} tokens vs ≈ ${sourceTokens.toLocaleString()} for the original route — about ${Math.round((1 - ratio) * 100)}% less per question, and reusable.`
      : `Markdown ≈ ${markdownTokens.toLocaleString()} tokens vs ≈ ${sourceTokens.toLocaleString()} for the original route. The win here is reuse and correctability, not size.`;
  return { markdownTokens, sourceTokens, ratio, savedPerAsk, summary };
}

/** One extracted text line with the layout hints a PDF/photo gives us. */
export type ExtractedLine = {
  text: string;
  /** Font size in points when known (digital PDF), else undefined. */
  fontSize?: number;
  bold?: boolean;
  monospace?: boolean;
  /** Left indent in points when known. */
  indent?: number;
  page?: number;
};

const LIST_MARKER = /^\s*(?:[-•*·]|\d{1,3}[.)]|[a-zA-Z][.)])\s+/;
const NUMBERED_HEADING = /^\s*(?:chapter|section|unit|module|part)\s+\d+\b/i;
const SECTION_NUMBER = /^\s*\d+(?:\.\d+){0,3}\s+[A-Z]/;
const EQUATION_HINT = /(?:=|\\frac|\\sqrt|\\int|\\sum|≤|≥|≠|→|±|×|÷|\^|_)/;

function isTableRow(text: string): boolean {
  // Two or more runs of 2+ spaces / tabs separating short cells.
  const cells = text.split(/\t+|\s{2,}/).filter((c) => c.trim());
  return cells.length >= 3 && cells.every((c) => c.trim().length <= 40);
}

function toTableRow(text: string): string {
  const cells = text.split(/\t+|\s{2,}/).map((c) => c.trim().replace(/\|/g, "\\|")).filter(Boolean);
  return `| ${cells.join(" | ")} |`;
}

function looksLikeEquation(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length > 160) return false;
  if (!EQUATION_HINT.test(trimmed)) return false;
  // Mostly symbols/numbers/short identifiers, not a sentence.
  const words = trimmed.split(/\s+/).filter((w) => /^[A-Za-z]{3,}$/.test(w));
  return words.length <= 3 && /[=<>]/.test(trimmed);
}

function headingLevel(line: ExtractedLine, bodySize: number): number | null {
  const text = line.text.trim();
  if (!text || text.length > 120) return null;
  if (LIST_MARKER.test(text) || isTableRow(text)) return null;
  if (line.fontSize && bodySize > 0) {
    const ratio = line.fontSize / bodySize;
    if (ratio >= 1.6) return 1;
    if (ratio >= 1.3) return 2;
    if (ratio >= 1.12 && (line.bold || text.length <= 80)) return 3;
  }
  if (NUMBERED_HEADING.test(text)) return 1;
  if (SECTION_NUMBER.test(text) && text.length <= 90 && !/[.!?]$/.test(text)) return 2;
  // Short ALL-CAPS line with no sentence punctuation reads as a heading.
  if (text.length >= 4 && text.length <= 80 && text === text.toUpperCase() && /[A-Z]/.test(text) && !/[.!?]$/.test(text)) return 2;
  if (line.bold && text.length <= 80 && !/[.!?]$/.test(text)) return 3;
  return null;
}

/**
 * Shape extracted lines into markdown: headings by relative font size
 * (or numbering/caps when sizes are unknown), lists, pipe tables,
 * fenced code for monospace runs, $$ LaTeX $$ for equation lines.
 * Deliberately conservative: a line we cannot classify stays a
 * paragraph — wrong structure teaches worse than plain text.
 */
export function linesToMarkdown(lines: ExtractedLine[]): string {
  const sizes = lines.map((l) => l.fontSize ?? 0).filter((s) => s > 0).sort((a, b) => a - b);
  const bodySize = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;
  const out: string[] = [];
  let inCode = false;
  let tableBuffer: string[] = [];
  let lastPage: number | undefined;

  const flushTable = () => {
    if (!tableBuffer.length) return;
    if (tableBuffer.length >= 2) {
      const [head, ...rest] = tableBuffer;
      const cols = (head.match(/\|/g) ?? []).length - 1;
      out.push(head, `| ${Array.from({ length: Math.max(cols, 1) }, () => "---").join(" | ")} |`, ...rest, "");
    } else {
      out.push(tableBuffer[0], "");
    }
    tableBuffer = [];
  };
  const closeCode = () => { if (inCode) { out.push("```", ""); inCode = false; } };

  for (const line of lines) {
    const text = line.text.replace(/\s+$/g, "");
    const trimmed = text.trim();
    if (line.page !== undefined && lastPage !== undefined && line.page !== lastPage) {
      flushTable(); closeCode();
      out.push(`<!-- page ${line.page} -->`, "");
    }
    if (line.page !== undefined) lastPage = line.page;
    if (!trimmed) { flushTable(); closeCode(); if (out.length && out[out.length - 1] !== "") out.push(""); continue; }

    if (line.monospace) {
      flushTable();
      if (!inCode) { out.push("```"); inCode = true; }
      out.push(text.replace(/^\s{0,4}/, ""));
      continue;
    }
    closeCode();

    if (isTableRow(trimmed)) { tableBuffer.push(toTableRow(trimmed)); continue; }
    flushTable();

    const level = headingLevel(line, bodySize);
    if (level) { out.push(`${"#".repeat(level)} ${trimmed}`, ""); continue; }
    if (looksLikeEquation(trimmed)) { out.push(`$$${trimmed}$$`, ""); continue; }
    if (LIST_MARKER.test(trimmed)) {
      const ordered = /^\s*\d{1,3}[.)]\s+/.test(trimmed);
      out.push(ordered ? trimmed : `- ${trimmed.replace(LIST_MARKER, "")}`);
      continue;
    }
    out.push(trimmed);
  }
  flushTable(); closeCode();
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

export type MarkdownQuality = {
  ok: boolean;
  chars: number;
  words: number;
  /** Fraction of characters that are printable text (garble detector). */
  printableRatio: number;
  reasons: string[];
};

/**
 * Quality gate for generation-from-markdown. Markdown that is too
 * short, too garbled (CID-font PDFs without ToUnicode maps extract
 * as symbol soup) or too low-confidence must NOT silently replace
 * the PDF route — generation falls back to sending the PDF to
 * Gemini, exactly as before this pipeline existed.
 */
export function markdownQuality(
  markdown: string,
  confidence: number,
  opts: { minChars?: number; minConfidence?: number } = {},
): MarkdownQuality {
  const minChars = opts.minChars ?? 400;
  const minConfidence = opts.minConfidence ?? 0.55;
  const text = markdown ?? "";
  const chars = text.trim().length;
  const words = text.split(/\s+/).filter(Boolean).length;
  const printable = [...text].filter((c) => /[\p{L}\p{N}\s.,;:!?'"()[\]{}<>|#*_`$%+\-=/@\\^~&]/u.test(c)).length;
  const printableRatio = text.length ? printable / text.length : 0;
  const reasons: string[] = [];
  if (chars < minChars) reasons.push(`only ${chars} characters extracted (need ${minChars}+)`);
  if (confidence < minConfidence) reasons.push(`extraction confidence ${Math.round(confidence * 100)}% is below ${Math.round(minConfidence * 100)}%`);
  if (printableRatio < 0.92) reasons.push("extracted text looks garbled (likely a scanned or encoded-font PDF)");
  if (words > 0 && chars / words < 2.5) reasons.push("extracted text is mostly fragments");
  return { ok: reasons.length === 0, chars, words, printableRatio, reasons };
}

/** Confidence bands shared by photo OCR and 2D extraction. */
export type ConfidenceBand = "high" | "medium" | "low" | "unusable";
export function confidenceBand(confidence: number): ConfidenceBand {
  if (confidence >= 0.8) return "high";
  if (confidence >= 0.6) return "medium";
  if (confidence >= 0.35) return "low";
  return "unusable";
}

export function confidenceWarning(confidence: number): string | null {
  const band = confidenceBand(confidence);
  if (band === "high") return null;
  if (band === "medium") return "Some of this extraction may be misread — check the markdown against your photo before relying on the answer.";
  if (band === "low") return "This extraction is low-confidence. Check every line, correct the markdown, or re-send a clearer, straighter photo.";
  return "Colosseum could not read this reliably enough to answer from it. Re-send a clearer, closer, well-lit photo.";
}

/**
 * Structured block for 2D material. The native structure travels
 * inside the markdown so every downstream model reads the same
 * netlist / edge list / data table instead of re-guessing pixels.
 */
export function structuredBlock(kind: DocumentKind, structured: string): string {
  const label: Record<DocumentKind, string> = {
    text: "text", handwriting: "handwriting", circuit: "netlist", graph: "data",
    flowchart: "mermaid", table: "table", geometry: "geometry", equation: "latex", mixed: "structured",
  };
  const body = structured.trim();
  if (!body) return "";
  if (kind === "table") return body; // already a markdown table
  if (kind === "equation") return body.startsWith("$$") ? body : `$$${body}$$`;
  return "```" + label[kind] + "\n" + body + "\n```";
}

export type VisionExtraction = {
  kind: DocumentKind;
  confidence: number;
  markdown: string;
  structured: string;
  warnings: string[];
};

/** Validate/normalise the vision model's JSON; never trust it raw. */
export function parseVisionExtraction(raw: unknown): VisionExtraction | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const markdown = typeof record.markdown === "string" ? record.markdown.trim().slice(0, MAX_PHOTO_MARKDOWN_CHARS) : "";
  if (!markdown) return null;
  const kind = isDocumentKind(record.kind) ? record.kind : "mixed";
  const rawConfidence = Number(record.confidence);
  const confidence = Number.isFinite(rawConfidence) ? Math.min(1, Math.max(0, rawConfidence)) : 0.5;
  const structured = typeof record.structured === "string" ? record.structured.trim().slice(0, 8000) : "";
  const warnings = Array.isArray(record.warnings)
    ? record.warnings.filter((w): w is string => typeof w === "string").map((w) => w.slice(0, 300)).slice(0, 6)
    : [];
  const block = structured ? structuredBlock(kind, structured) : "";
  const full = block && !markdown.includes(block) ? `${markdown}\n\n${block}\n` : `${markdown}\n`;
  return { kind, confidence, markdown: full, structured, warnings };
}

/** Prompt contract for the one vision pass. Kept here so tests pin it. */
export const VISION_EXTRACTION_INSTRUCTION = [
  "You convert one student photo (notes, a textbook page, a diagram) into canonical markdown. Return ONLY JSON matching the schema.",
  "First classify kind: text, handwriting, circuit, graph, flowchart, table, geometry, equation, or mixed.",
  "markdown: faithful transcription with # headings, - lists, | pipe tables |, ``` code fences, and $LaTeX$ / $$LaTeX$$ for mathematics. Transcribe, do not solve, summarise or invent. Mark illegible spans as [illegible].",
  "structured: the native structure of any 2D material, else empty string. circuit -> netlist lines like 'R1 n1 n2 10k' plus node list; graph -> CSV data table of plotted points/series with axis labels and units; flowchart -> Mermaid flowchart edge list; table -> the markdown table; geometry -> coordinates, lengths and angles plus LaTeX relations; equation -> the LaTeX.",
  "confidence: 0..1, your honest legibility/accuracy estimate. Blurry, cropped, glare or ambiguous diagram connections must lower it below 0.6; unreadable below 0.35.",
  "warnings: short strings naming anything ambiguous (e.g. 'wire from R2 may connect to n3 or n4').",
].join("\n");

/**
 * Privacy routing, stated once and tested:
 * - The photo/PDF itself goes to Gemini only. Never Groq/Qwen.
 * - Council models (GPT-OSS, Qwen) may reason over the extracted
 *   markdown TEXT only, and only with the student's explicit consent
 *   tick for that photo (the markdown can contain their handwriting).
 * - Single-model answers stay Gemini-only, so no consent is needed
 *   beyond sending the photo itself.
 */
export type PhotoRouteDecision =
  | { ok: true; visionProvider: "gemini"; councilProviders: ("gemini" | "gpt-oss" | "qwen")[] }
  | { ok: false; error: string };

export function photoRouteDecision(input: {
  council: boolean;
  councilMarkdownConsent: boolean;
}): PhotoRouteDecision {
  if (input.council && !input.councilMarkdownConsent) {
    return {
      ok: false,
      error:
        "AI Council would send the extracted markdown text (not your photo) to Groq-hosted models. Tick the consent box to allow that, or turn Council off to keep everything with Gemini.",
    };
  }
  return {
    ok: true,
    visionProvider: "gemini",
    councilProviders: input.council ? ["gemini", "gpt-oss", "qwen"] : ["gemini"],
  };
}

export const PHOTO_PRIVACY_COPY =
  "Your photo goes to Google Gemini once, to turn it into markdown text. The assistant then answers from that markdown. Your photo is never sent to Groq or Qwen.";
export const PHOTO_COUNCIL_CONSENT_COPY =
  "With AI Council on, the extracted markdown text (not the photo) is also sent to Groq-hosted models (GPT-OSS answers, Qwen judges). Tick to allow that for this photo.";

/** On-device compression plan: longest side cap, JPEG quality. */
export const PHOTO_MAX_DIMENSION = 1600;
export const PHOTO_JPEG_QUALITY = 0.82;
export const THUMBNAIL_MAX_DIMENSION = 320;

export function scaledDimensions(
  width: number,
  height: number,
  maxDimension: number = PHOTO_MAX_DIMENSION,
): { width: number; height: number; scaled: boolean } {
  if (!(width > 0) || !(height > 0)) return { width: 0, height: 0, scaled: false };
  const longest = Math.max(width, height);
  if (longest <= maxDimension) return { width, height, scaled: false };
  const factor = maxDimension / longest;
  return { width: Math.max(1, Math.round(width * factor)), height: Math.max(1, Math.round(height * factor)), scaled: true };
}

/** Document-meta helpers: canonical markdown lives beside course/name. */
export type DocumentMetaWithMarkdown = {
  path: string;
  course: string;
  displayName?: string;
  markdown?: DocumentMarkdown;
};

export function upsertDocumentMarkdown<T extends DocumentMetaWithMarkdown>(
  meta: T[],
  path: string,
  markdown: DocumentMarkdown,
): T[] {
  const capped: DocumentMarkdown = {
    ...markdown,
    markdown: markdown.markdown.slice(0, MAX_DOCUMENT_MARKDOWN_CHARS),
  };
  const existing = meta.find((item) => item.path === path);
  if (existing) return meta.map((item) => (item.path === path ? { ...item, markdown: capped } : item));
  return [...meta, { path, course: "", markdown: capped } as T];
}

export function documentMarkdownFor<T extends DocumentMetaWithMarkdown>(
  meta: T[] | undefined,
  path: string,
): DocumentMarkdown | undefined {
  return (meta ?? []).find((item) => item.path === path)?.markdown;
}

/** Edited markdown keeps provenance but is marked as the student's text. */
export function editedDocumentMarkdown(previous: DocumentMarkdown, markdown: string, now: string): DocumentMarkdown {
  const text = markdown.slice(0, MAX_DOCUMENT_MARKDOWN_CHARS);
  return {
    ...previous,
    markdown: text,
    source: "edited",
    tokenEstimate: estimateTextTokens(text),
    updatedAt: now,
  };
}

/**
 * Document privacy routing, stated once and tested: library documents
 * (PDF, PPTX, XLSX) and their canonical markdown are private to the
 * account. Conversion runs on Colosseum's server with no AI provider.
 * Generation sends markdown text (or, for PDFs whose markdown fails
 * the quality gate, the PDF itself) to Gemini only — never Groq,
 * Qwen or DeepSeek. Office originals are never uploaded to any model:
 * generation reads their markdown, and weak markdown is refused
 * before charging instead of silently sending the file elsewhere.
 */
export const DOCUMENT_PRIVACY_COPY =
  "Your document (PDF, PowerPoint or Excel) is stored in your private library and converted to markdown on Colosseum’s server — no AI provider sees it for conversion. Generation reads that markdown with Google Gemini only; your documents and markdown are never sent to Groq, Qwen or DeepSeek.";
