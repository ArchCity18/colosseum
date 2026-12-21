/**
 * Minimal, safe markdown block/inline parsing for study text.
 *
 * Pure functions only: the renderer maps blocks to React elements, so
 * model output is always escaped by React. There is no HTML string in
 * this pipeline and links/images/raw HTML are deliberately not parsed —
 * they stay inert text.
 */

export type MarkdownBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "table"; header: string[]; rows: string[][] }
  | { type: "rule" };

export type InlinePart = {
  text: string;
  code?: boolean;
  bold?: boolean;
  italic?: boolean;
};

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const UL_ITEM = /^\s*[-*+]\s+(.+)$/;
const OL_ITEM = /^\s*\d{1,3}[.)]\s+(.+)$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$/;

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
    isTableStart(lines, index)
  );
}

/** Parse a plain-text segment (code fences already removed) into blocks. */
export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
  const lines = (input ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2].trim() });
      index += 1;
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ type: "rule" });
      index += 1;
      continue;
    }

    if (isTableStart(lines, index)) {
      const header = splitTableRow(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && lines[index].trim() && lines[index].includes("|")) {
        const cells = splitTableRow(lines[index]);
        // Normalise ragged rows to the header width.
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
        const match = lines[index].match(ordered ? OL_ITEM : UL_ITEM);
        if (!match) break;
        items.push(match[1].trim());
        index += 1;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    const paragraph: string[] = [line.trim()];
    index += 1;
    while (index < lines.length && lines[index].trim() && !startsBlock(lines, index)) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    blocks.push({ type: "paragraph", text: paragraph.join("\n") });
  }

  return blocks;
}

/**
 * Inline formatting: `code` first (its contents are literal), then
 * **bold**, then *italic*. Underscore emphasis is deliberately not
 * parsed so identifiers like salary_log stay intact.
 */
export function parseInlineFormatting(text: string): InlinePart[] {
  const parts: InlinePart[] = [];
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > cursor) parts.push({ text: text.slice(cursor, match.index) });
    if (match[1] !== undefined) parts.push({ text: match[1], code: true });
    else if (match[2] !== undefined) parts.push({ text: match[2], bold: true });
    else parts.push({ text: match[3], italic: true });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor) });
  return parts.filter((part) => part.text.length > 0);
}
