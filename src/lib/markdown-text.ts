import { parseCodeSegments } from "./code-text";

/**
 * Minimal, safe markdown block/inline parsing for study text.
 *
 * Pure functions only: the renderer maps blocks to React elements, so
 * model output is always escaped by React. There is no HTML string in
 * this pipeline. Links render only for http(s)/mailto targets; images
 * and raw HTML stay inert text.
 *
 * The parser also normalises the decorations models love to add —
 * emoji-number headings (1️⃣), stray ** markers, excessive --- rules —
 * so raw markdown characters never reach the reader.
 */

export type MarkdownBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | { type: "list"; ordered: boolean; items: string[]; start?: number }
  | { type: "table"; header: string[]; rows: string[][] }
  | { type: "quote"; text: string }
  | { type: "rule" };

export type InlinePart = {
  text: string;
  code?: boolean;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  href?: string;
};

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,}|(?:-\s+){2,}-?|(?:\*\s+){2,}\*?)\s*$/;
const UL_ITEM = /^\s*[-*+•▪◦]\s+(?:\[[ xX]\]\s+)?(.+)$/;
const OL_ITEM = /^\s*(\d{1,3})[.)]\s+(.+)$/;
const QUOTE = /^\s*>\s?(.*)$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$/;
const SETEXT = /^\s*(=+|-+)\s*$/;

/**
 * Clean a heading the way a human editor would: keycap-emoji numbers
 * become plain numbers, leading decorative emoji/symbols drop, and
 * wrapping bold markers disappear.
 */
export function normaliseHeadingText(raw: string): string {
  let text = raw.trim();
  // 1️⃣ / 2️⃣ … (digit + variation selector + combining enclosing keycap)
  text = text.replace(/(\d)️?⃣/g, "$1.");
  text = text.replace(/^🔟\s*/, "10. ");
  // Wrapping emphasis: **Title** / __Title__
  text = text.replace(/^\*\*(.+)\*\*$/, "$1").replace(/^__(.+)__$/, "$1");
  // Leading decorative emoji / dingbats / arrows, but keep a leading
  // number ("1. Why triggers") and letters.
  text = text.replace(
    /^[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}▶►→•·\-–—:]+\s*/u,
    ""
  );
  return text.trim();
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function isTableStart(lines: string[], index: number): boolean {
  return (
    index + 1 < lines.length &&
    lines[index].includes("|") &&
    TABLE_SEPARATOR.test(lines[index + 1]) &&
    splitTableRow(lines[index]).length >= 2
  );
}

function startsBlock(lines: string[], index: number): boolean {
  const line = lines[index];
  return (
    HEADING.test(line) ||
    RULE.test(line) ||
    UL_ITEM.test(line) ||
    OL_ITEM.test(line) ||
    QUOTE.test(line) ||
    isTableStart(lines, index)
  );
}

/** Parse a plain-text segment (code fences already removed) into blocks. */
export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
  const lines = (input ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  const pushRule = () => {
    // One subtle divider at most; never lead with one, never stack them.
    if (blocks.length === 0) return;
    if (blocks[blocks.length - 1].type === "rule") return;
    blocks.push({ type: "rule" });
  };

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      const text = normaliseHeadingText(heading[2]);
      if (text) blocks.push({ type: "heading", level: heading[1].length, text });
      index += 1;
      continue;
    }

    // Setext heading: a text line underlined with === or ---.
    if (
      index + 1 < lines.length &&
      SETEXT.test(lines[index + 1]) &&
      /[A-Za-z0-9]/.test(line) &&
      !RULE.test(line) &&
      !UL_ITEM.test(line) &&
      !OL_ITEM.test(line) &&
      !line.includes("|")
    ) {
      const level = lines[index + 1].trim().startsWith("=") ? 1 : 2;
      const text = normaliseHeadingText(line);
      if (text) blocks.push({ type: "heading", level, text });
      index += 2;
      continue;
    }

    if (RULE.test(line)) {
      pushRule();
      index += 1;
      continue;
    }

    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (index < lines.length && QUOTE.test(lines[index])) {
        quoted.push(lines[index].match(QUOTE)![1].trim());
        index += 1;
      }
      const text = quoted.filter(Boolean).join("\n");
      if (text) blocks.push({ type: "quote", text });
      continue;
    }

    if (isTableStart(lines, index)) {
      const header = splitTableRow(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && lines[index].trim() && lines[index].includes("|")) {
        const cells = splitTableRow(lines[index]);
        while (cells.length < header.length) cells.push("");
        rows.push(cells.slice(0, header.length));
        index += 1;
      }
      blocks.push({ type: "table", header, rows });
      continue;
    }

    const ul = line.match(UL_ITEM);
    const ol = line.match(OL_ITEM);
    if (ul || ol) {
      const ordered = Boolean(ol);
      const items: string[] = [];
      while (index < lines.length) {
        const current = lines[index];
        const match = current.match(ordered ? OL_ITEM : UL_ITEM);
        if (match) {
          items.push((ordered ? match[2] : match[1]).trim());
          index += 1;
          continue;
        }
        // Indented continuation line belongs to the previous item.
        if (items.length > 0 && /^\s{2,}\S/.test(current) && !startsBlock(lines, index)) {
          items[items.length - 1] += `\n${current.trim()}`;
          index += 1;
          continue;
        }
        break;
      }
      blocks.push(ol ? { type: "list", ordered, items, start: Number(ol[1]) } : { type: "list", ordered, items });
      continue;
    }

    const paragraph: string[] = [line.trim()];
    index += 1;
    while (index < lines.length && lines[index].trim() && !startsBlock(lines, index)) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    const text = paragraph.join("\n");
    // A lone short bold line is a heading the model forgot to mark up.
    const loneBold = text.match(/^\*\*([^*]{2,80})\*\*:?$/);
    if (loneBold && !/[.!?]$/.test(loneBold[1].trim())) {
      blocks.push({ type: "heading", level: 3, text: normaliseHeadingText(loneBold[1]) });
    } else {
      blocks.push({ type: "paragraph", text });
    }
  }

  // A trailing divider adds nothing.
  if (blocks.length > 0 && blocks[blocks.length - 1].type === "rule") blocks.pop();
  return blocks;
}

const SAFE_HREF = /^(https?:\/\/|mailto:)/i;

/**
 * Remove leftover markdown markers from a plain-text run: unmatched
 * ** / __ / ~~ / backticks never show. A single * is kept — it is
 * usually multiplication (a * b) or a pointer (*ptr), real content.
 */
function cleanPlainRun(text: string): string {
  return text
    .replace(/\*\*+/g, "")
    .replace(/__+/g, "")
    .replace(/~~+/g, "")
    .replace(/`+/g, "");
}

/**
 * Inline formatting: `code` first (literal), links, ***bold-italic***,
 * **bold**, __bold__, *italic*, _italic_ (word-boundary only, so
 * salary_log stays intact), ~~strike~~. Images collapse to their alt
 * text. Anything unmatched is cleaned, not shown raw.
 */
export function parseInlineFormatting(text: string): InlinePart[] {
  const parts: InlinePart[] = [];
  const pattern =
    /`([^`\n]+)`|!\[([^\]\n]*)\]\(([^)\s]+)\)|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*\*([^*\n]+)\*\*\*|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|\*([^*\s][^*\n]*?[^*\s]|[^*\s])\*|(?<![A-Za-z0-9_])_([^_\s][^_\n]*?[^_\s]|[^_\s])_(?![A-Za-z0-9_])/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  const pushPlain = (run: string) => {
    const cleaned = cleanPlainRun(run);
    if (cleaned) parts.push({ text: cleaned });
  };
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > cursor) pushPlain(text.slice(cursor, match.index));
    if (match[1] !== undefined) parts.push({ text: match[1], code: true });
    else if (match[2] !== undefined) {
      if (match[2].trim()) parts.push({ text: match[2].trim() });
    } else if (match[4] !== undefined) {
      const href = match[5];
      if (SAFE_HREF.test(href)) parts.push({ text: cleanPlainRun(match[4]), href });
      else pushPlain(match[4]);
    } else if (match[6] !== undefined) parts.push({ text: match[6], bold: true, italic: true });
    else if (match[7] !== undefined) parts.push({ text: match[7], bold: true });
    else if (match[8] !== undefined) parts.push({ text: match[8], bold: true });
    else if (match[9] !== undefined) parts.push({ text: match[9], strike: true });
    else if (match[10] !== undefined) parts.push({ text: match[10], italic: true });
    else if (match[11] !== undefined) parts.push({ text: match[11], italic: true });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) pushPlain(text.slice(cursor));
  return parts.filter((part) => part.text.length > 0);
}

/** Plain-text version of model markdown, for copy-to-clipboard. */
export function markdownToPlainText(input: string): string {
  const out: string[] = [];
  for (const segment of parseCodeSegments(input)) {
    if (segment.type === "code") { out.push(segment.code); continue; }
    for (const block of parseMarkdownBlocks(segment.text)) {
    if (block.type === "heading") out.push(block.text);
    else if (block.type === "paragraph" || block.type === "quote")
      out.push(parseInlineFormatting(block.text).map((p) => p.text).join(""));
    else if (block.type === "list")
      out.push(
        block.items
          .map((item, i) => `${block.ordered ? `${(block.start ?? 1) + i}.` : "•"} ${parseInlineFormatting(item).map((p) => p.text).join("")}`)
          .join("\n")
      );
    else if (block.type === "table") {
      const row = (cells: string[]) =>
        cells.map((c) => parseInlineFormatting(c).map((p) => p.text).join("")).join("  |  ");
      out.push([row(block.header), ...block.rows.map(row)].join("\n"));
    }
    }
  }
  return out.join("\n\n").trim();
}
