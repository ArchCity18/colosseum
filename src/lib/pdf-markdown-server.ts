import { inflateSync } from "node:zlib";
import {
  estimatePdfTokens,
  estimateTextTokens,
  linesToMarkdown,
  markdownQuality,
  type DocumentMarkdown,
  type ExtractedLine,
  MAX_DOCUMENT_MARKDOWN_CHARS,
} from "./document-markdown";
import { DocumentBudgetError, ExtractionBudget } from "./extraction-budget-server";

export { DocumentBudgetError };

/**
 * Digital-PDF -> markdown extraction on the server, no new dependency.
 *
 * Why not pdfjs/unpdf? They are excellent, but they add megabytes to a
 * Render free-tier cold start to solve a problem that, for *digital*
 * PDFs (the common textbook/handout case), is mostly "inflate the
 * content streams and read the text-showing operators". This extractor
 * does exactly that with node:zlib, tracking font size (headings),
 * text position (line breaks, table columns) and monospace fonts
 * (code). Its limits are honest and gated:
 * - Scanned/image PDFs have no text operators -> empty extraction.
 * - CID-encoded fonts without a ToUnicode map extract as garble.
 * Both are caught by markdownQuality() and generation falls back to
 * the existing Gemini PDF route. Nothing here ever sends the PDF to
 * Groq/Qwen; extraction is local CPU only and costs no AI credit.
 *
 * Safety bounds: decompressed stream total is capped (zip-bomb PDFs),
 * page/line counts are capped, and malformed streams are skipped,
 * never thrown on.
 */

const MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_LINES = 20_000;
const MAX_STREAMS = 2_000;
const MAX_PAGES = 10_000;
const MAX_HEX_CHARS = 200_000;
const MAX_TOKEN_STACK = 64;

export type PdfExtraction = {
  markdown: string;
  pages: number;
  lines: ExtractedLine[];
  confidence: number;
  quality: ReturnType<typeof markdownQuality>;
  warnings: string[];
  documentMarkdown: DocumentMarkdown;
};

function decodePdfString(raw: string): string {
  // Literal string escapes: \( \) \\ \n \r \t and octal \ddd.
  return raw.replace(/\\(n|r|t|b|f|\(|\)|\\|[0-7]{1,3})/g, (_, esc: string) => {
    switch (esc) {
      case "n": return "\n";
      case "r": return "\r";
      case "t": return "\t";
      case "b": return "\b";
      case "f": return "\f";
      case "(": return "(";
      case ")": return ")";
      case "\\": return "\\";
      default: return String.fromCharCode(parseInt(esc, 8));
    }
  });
}

function decodeHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, "").slice(0, MAX_HEX_CHARS);
  const bytes: number[] = [];
  for (let i = 0; i + 1 < clean.length; i += 2) bytes.push(parseInt(clean.slice(i, i + 2), 16));
  // UTF-16BE with BOM (common for ToUnicode-mapped text), else Latin-1.
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    return out;
  }
  // Chunked: spreading a huge byte array overflows the call stack.
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode(...bytes.slice(i, i + 8192));
  }
  return out;
}

/** Extract content streams (FlateDecode or plain) in file order. */
function contentStreams(text: string, budget: ExtractionBudget, warnings: string[]): string[] {
  const streams: string[] = [];
  let total = 0;
  let seen = 0;
  const pattern = /stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    seen += 1;
    if (seen > MAX_STREAMS) {
      warnings.push("That PDF has more content streams than Colosseum converts; later pages may be missing from the markdown.");
      break;
    }
    budget.checkTime();
    const start = match.index + match[0].length;
    const end = text.indexOf("endstream", start);
    if (end === -1) break;
    const raw = Buffer.from(text.slice(start, end).replace(/\r?\n$/, ""), "latin1");
    pattern.lastIndex = end + "endstream".length;
    // Aggregate cap checked BEFORE allocating/retaining each stream:
    // inflate output is capped at the remaining allowance, so a
    // zip-bomb PDF errors on the stream that crosses the budget
    // instead of after the whole total is already in memory.
    const remaining = MAX_DECOMPRESSED_BYTES - total;
    if (remaining <= 0) {
      warnings.push("That PDF expands beyond Colosseum’s conversion limit; the markdown may be incomplete.");
      break;
    }
    let decoded: Buffer | null = null;
    try {
      decoded = inflateSync(raw, { maxOutputLength: remaining });
    } catch {
      // Not flate (or corrupt/over-budget): treat as plain only if it
      // looks like a content stream and fits the remaining budget.
      if (raw.length <= remaining) {
        const asText = raw.toString("latin1");
        if (/\b(BT|Tj|TJ|Tf)\b/.test(asText)) decoded = raw;
      } else {
        warnings.push("A PDF content stream expands beyond Colosseum’s conversion limit and was skipped.");
      }
    }
    if (!decoded) continue;
    total += decoded.length;
    budget.consumeInflated(decoded.length);
    const asText = decoded.toString("latin1");
    if (/\bTj\b|\bTJ\b|'\s*$|"\s*$/m.test(asText) || asText.includes("BT")) streams.push(asText);
  }
  return streams;
}

function countPages(text: string): number {
  const pageObjects = (text.match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length;
  // A crafted /Count must not inflate sizing/token estimates.
  if (pageObjects > 0) return Math.min(pageObjects, MAX_PAGES);
  const count = /\/Type\s*\/Pages[^>]*\/Count\s+(\d+)/.exec(text);
  return count ? Math.min(MAX_PAGES, Math.max(1, parseInt(count[1], 10))) : 1;
}

const MONOSPACE_FONT = /courier|mono|consolas|menlo|typewriter/i;
const BOLD_FONT = /bold|black|heavy|semibold/i;

/**
 * Parse one content stream's text operators into lines.
 * Handles: BT/ET, Tf (font+size), Td/TD/Tm/T* (position), Tj, TJ
 * (kerning arrays; large negative adjustments become spaces), ' and ".
 */
function linesFromContentStream(stream: string, page: number, budget: ExtractionBudget, lineBudget: number): ExtractedLine[] {
  const lines: ExtractedLine[] = [];
  let fontSize: number | undefined;
  let fontName = "";
  let x = 0;
  let y = 0;
  let current = "";
  let currentX = 0;
  let currentSize: number | undefined;
  let currentFont = "";

  const flush = () => {
    const text = current.replace(/\s+/g, " ").trim();
    if (text) {
      lines.push({
        text,
        fontSize: currentSize,
        bold: BOLD_FONT.test(currentFont),
        monospace: MONOSPACE_FONT.test(currentFont),
        indent: currentX,
        page,
      });
    }
    current = "";
  };
  const append = (chunk: string) => {
    if (!chunk) return;
    if (!current) { currentX = x; currentSize = fontSize; currentFont = fontName; }
    current += chunk;
  };

  // Tokenise: strings, hex strings, arrays, numbers, names, operators.
  const tokenPattern =
    /\((?:\\.|[^\\()])*\)|<([0-9A-Fa-f\s]+)>|\[((?:\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>|-?\d+(?:\.\d+)?|\s)+)\]|(\/[A-Za-z0-9_+-]+)|(-?\d+(?:\.\d+)?)|([A-Za-z'"*]{1,3})/g;
  const stack: (string | number)[] = [];
  let match: RegExpExecArray | null;
  let tokens = 0;
  while ((match = tokenPattern.exec(stream)) !== null) {
    tokens += 1;
    if (tokens % 8192 === 0) budget.checkTime();
    if (lines.length >= lineBudget) break;
    if (stack.length > MAX_TOKEN_STACK) stack.length = 0;
    const [whole, hex, arrayBody, name, number, operator] = match;
    if (whole.startsWith("(")) { stack.push(decodePdfString(whole.slice(1, -1))); continue; }
    if (hex !== undefined) { stack.push(decodeHexString(hex)); continue; }
    if (arrayBody !== undefined) {
      // TJ array: strings joined; kern < -120 (thousandths of em) = space.
      let joined = "";
      const partPattern = /\((?:\\.|[^\\()])*\)|<([0-9A-Fa-f\s]+)>|(-?\d+(?:\.\d+)?)/g;
      let part: RegExpExecArray | null;
      while ((part = partPattern.exec(arrayBody)) !== null) {
        if (part[0].startsWith("(")) joined += decodePdfString(part[0].slice(1, -1));
        else if (part[1] !== undefined) joined += decodeHexString(part[1]);
        else if (part[2] !== undefined && Number(part[2]) < -120 && joined && !joined.endsWith(" ")) joined += " ";
      }
      stack.push(joined);
      continue;
    }
    if (name) { stack.push(name); continue; }
    if (number !== undefined) { stack.push(Number(number)); continue; }
    if (!operator) continue;

    switch (operator) {
      case "Tf": {
        const size = stack.pop();
        const font = stack.pop();
        if (typeof size === "number") fontSize = size;
        if (typeof font === "string") fontName = font;
        break;
      }
      case "Td":
      case "TD": {
        const dy = stack.pop();
        const dx = stack.pop();
        if (typeof dy === "number" && Math.abs(dy) > 2) { flush(); y += dy; }
        if (typeof dx === "number") {
          // A big horizontal jump on the same line = a table column gap.
          if (current && Math.abs(dx) > 24) append("  ");
          x += dx;
        }
        break;
      }
      case "Tm": {
        const f = stack.pop(); stack.pop(); stack.pop(); stack.pop(); stack.pop();
        const e = stack.pop();
        if (typeof f === "number" && Math.abs(f - y) > 2) { flush(); y = f; }
        if (typeof e === "number") x = e;
        break;
      }
      case "T*":
        flush();
        break;
      case "Tj":
      case "'":
      case '"': {
        const value = stack.pop();
        if (operator !== "Tj") flush();
        if (typeof value === "string") append(value);
        break;
      }
      case "TJ": {
        const value = stack.pop();
        if (typeof value === "string") append(value);
        break;
      }
      case "ET":
        flush();
        break;
      default:
        break;
    }
    // Operators consume their operands; anything left is stale.
    if (/^[A-Za-z'"*]{1,3}$/.test(operator)) stack.length = 0;
  }
  flush();
  return lines;
}

export function extractPdfMarkdown(
  bytes: Uint8Array,
  now: string = new Date().toISOString(),
  budget: ExtractionBudget = new ExtractionBudget(),
): PdfExtraction {
  // One latin1 view shared by page count + stream scan (was two
  // whole-file string copies of up to 50 MB).
  const text = Buffer.from(bytes).toString("latin1");
  const pages = countPages(text);
  const warnings: string[] = [];
  const streams = contentStreams(text, budget, warnings);
  const lines: ExtractedLine[] = [];
  streams.forEach((stream, index) => {
    if (lines.length >= MAX_LINES) return;
    budget.checkTime();
    // Streams are in file order; page attribution is approximate when a
    // PDF splits one page across streams, so only label pages when the
    // stream count matches the page count.
    const page = streams.length === pages ? index + 1 : undefined;
    lines.push(
      ...linesFromContentStream(stream, page ?? 1, budget, MAX_LINES - lines.length)
        .map((line) => ({ ...line, page })),
    );
  });
  if (lines.length >= MAX_LINES) {
    warnings.push("That PDF has more text lines than Colosseum converts; the markdown may be incomplete.");
  }

  const fullMarkdown = lines.length ? linesToMarkdown(lines.slice(0, MAX_LINES)) : "";
  // Cap to the client schema (150k): uncapped markdown was silently
  // dropped by workspace validation, losing the documentMeta item.
  const markdown = fullMarkdown.slice(0, MAX_DOCUMENT_MARKDOWN_CHARS);
  if (markdown.length < fullMarkdown.length) {
    warnings.push(`Markdown was capped at ${MAX_DOCUMENT_MARKDOWN_CHARS.toLocaleString()} characters; the original PDF keeps everything.`);
  }
  const charsPerPage = pages > 0 ? markdown.trim().length / pages : 0;
  // Confidence: a digital text layer yields hundreds of chars/page.
  // Near-zero means scanned; garble is penalised by printable ratio.
  const probe = markdownQuality(markdown, 1, { minChars: 0, minConfidence: 0 });
  let confidence = 0;
  if (charsPerPage >= 800) confidence = 0.92;
  else if (charsPerPage >= 300) confidence = 0.82;
  else if (charsPerPage >= 120) confidence = 0.65;
  else if (charsPerPage >= 40) confidence = 0.45;
  else if (charsPerPage > 0) confidence = 0.25;
  if (probe.printableRatio < 0.92) confidence = Math.min(confidence, 0.3);
  confidence = Math.round(confidence * 100) / 100;

  const quality = markdownQuality(markdown, confidence);
  return {
    markdown,
    pages,
    lines,
    confidence,
    quality,
    warnings,
    documentMarkdown: {
      markdown,
      source: "digital-pdf",
      kind: "text",
      confidence,
      tokenEstimate: estimateTextTokens(markdown),
      sourceTokenEstimate: estimatePdfTokens(pages),
      pages,
      warnings,
      updatedAt: now,
    },
  };
}
