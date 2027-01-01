import { inflateRawSync } from "node:zlib";
import {
  estimateTextTokens,
  markdownQuality,
  MAX_DOCUMENT_MARKDOWN_CHARS,
  type DocumentMarkdown,
} from "./document-markdown";
import type { DocumentFileKind } from "./document-types";
import { DocumentBudgetError, ExtractionBudget } from "./extraction-budget-server";

export { DocumentBudgetError };

/**
 * PPTX/XLSX -> canonical markdown, extracted locally on the server.
 *
 * Teaching note — why no library: a .pptx/.xlsx file is a zip of XML
 * parts (Office Open XML). Reading it is therefore two small, well
 * understood jobs: unzip (node:zlib, already used for PDF streams)
 * and walk XML. A general Office library would add megabytes to a
 * Render free-tier cold start and a supply-chain surface that parses
 * hostile files for us; this extractor parses only the parts it needs,
 * with hard caps at every step:
 *
 * - Zip guards: entry count, total/per-entry decompressed size and
 *   compression ratio are checked from the central directory BEFORE
 *   anything is inflated (zip bombs), encrypted entries and unknown
 *   compression methods are refused, and only XML/text parts are ever
 *   decompressed — embedded media is noted as a placeholder, never
 *   decoded (no OCR in v1, and no silent loss: alt text is kept).
 * - XML guards: DOCTYPE/ENTITY declarations are rejected outright
 *   (XXE / billion-laughs), only the five predefined entities and
 *   numeric character references are decoded, external relationships
 *   are never fetched, and node/depth counts are capped.
 * - Macros: macro-enabled types never reach here (extension gate),
 *   and a package containing vbaProject.bin or a macro content type
 *   is rejected even if renamed to .pptx/.xlsx. Nothing is executed.
 *
 * The output is the same canonical markdown the PDF pipeline produces:
 * stored synced, viewable/editable/downloadable, and the only thing
 * generation reads. The original file stays in the private library.
 */

export class OfficeFormatError extends Error {
  readonly userMessage: string;
  constructor(userMessage: string) {
    super(userMessage);
    this.userMessage = userMessage;
  }
}

const MAX_ZIP_ENTRIES = 3_000;
/** Declared-size pre-checks (fast refusal); ACTUAL inflated bytes are
 * verified per entry and charged to the aggregate ExtractionBudget. */
const MAX_TOTAL_UNCOMPRESSED = 256 * 1024 * 1024;
const MAX_ENTRY_UNCOMPRESSED = 32 * 1024 * 1024;
const MAX_COMPRESSION_RATIO = 200;
const MAX_XML_DEPTH = 64;
const MAX_XML_ATTRS_PER_NODE = 64;
const MAX_ENTRY_NAME_CHARS = 512;
const MAX_CELL_CHARS = 2_000;
const MAX_SHARED_STRINGS = 200_000;
const MAX_TABLE_ROWS = 200;
const MAX_TABLE_COLS = 30;

/** Spreadsheet markdown caps: explicit truncation, never silent. */
export const MAX_SHEET_ROWS = 500;
export const MAX_SHEET_COLS = 30;
export const MAX_SHEETS = 50;
export const MAX_SLIDES = 500;

type ZipEntry = {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  encrypted: boolean;
  crc32: number;
};

/** CRC-32 (IEEE) so inflated bytes are verified, not just measured. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readZipDirectory(bytes: Uint8Array): ZipEntry[] {
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new OfficeFormatError("That file doesn’t look like a valid Office file (it isn’t a zip archive).");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End Of Central Directory: scan the last 64 KiB for its signature.
  let eocd = -1;
  const scanStart = Math.max(0, bytes.length - 65_557);
  for (let i = bytes.length - 22; i >= scanStart; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw new OfficeFormatError("That Office file is damaged (no zip directory found). Re-save it and try again.");
  const damaged = () => new OfficeFormatError("That Office file is damaged (corrupt zip directory). Re-save it and try again.");
  // Single-disk archive, comment exactly reaching EOF, and a central
  // directory that ends where the EOCD begins — anything else is a
  // crafted/malformed container, refused before any inflation.
  if (view.getUint16(eocd + 4, true) !== 0 || view.getUint16(eocd + 6, true) !== 0) throw damaged();
  if (eocd + 22 + view.getUint16(eocd + 20, true) !== bytes.length) throw damaged();
  const entryCount = view.getUint16(eocd + 10, true);
  if (view.getUint16(eocd + 8, true) !== entryCount) throw damaged();
  const centralSize = view.getUint32(eocd + 12, true);
  if (view.getUint32(eocd + 16, true) + centralSize !== eocd) throw damaged();
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new OfficeFormatError(`That file contains ${entryCount.toLocaleString()} parts, over Colosseum’s ${MAX_ZIP_ENTRIES.toLocaleString()}-part safety limit.`);
  }
  let offset = view.getUint32(eocd + 16, true);
  const entries: ZipEntry[] = [];
  let totalUncompressed = 0;
  for (let i = 0; i < entryCount; i += 1) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) {
      throw new OfficeFormatError("That Office file is damaged (corrupt zip directory). Re-save it and try again.");
    }
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    if (nameLength > MAX_ENTRY_NAME_CHARS || offset + 46 + nameLength + extraLength + commentLength > eocd) throw damaged();
    const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    // No absolute/traversal part names, no NULs: part lookup is by
    // exact name, and a crafted name must not alias a real part.
    if (!name || name.includes("\0") || name.startsWith("/") || name.split(/[\\/]/).includes("..")) throw damaged();
    // Zip64 sentinel sizes would need the extra field; refuse rather
    // than guess — real lecturer files are nowhere near 4 GiB parts.
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new OfficeFormatError("That Office file uses Zip64 parts Colosseum doesn’t read. Re-save it as a standard .pptx/.xlsx.");
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED) {
      throw new OfficeFormatError("That file expands to more than 256 MB when unzipped, over Colosseum’s safety limit.");
    }
    if (uncompressedSize > MAX_ENTRY_UNCOMPRESSED) {
      throw new OfficeFormatError("One part of that file expands to more than 32 MB, over Colosseum’s safety limit.");
    }
    if (compressedSize > 0 && uncompressedSize / compressedSize > MAX_COMPRESSION_RATIO && uncompressedSize > 1024 * 1024) {
      throw new OfficeFormatError("That file’s compression ratio looks like a zip bomb, so Colosseum refused it.");
    }
    entries.push({
      name, method, compressedSize, uncompressedSize, localHeaderOffset,
      encrypted: (flags & 1) === 1,
      crc32: view.getUint32(offset + 16, true),
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function readZipEntry(bytes: Uint8Array, entry: ZipEntry, budget: ExtractionBudget): Uint8Array {
  if (entry.encrypted) throw new OfficeFormatError("That Office file is password-protected. Remove the password, re-save, and try again.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = entry.localHeaderOffset;
  if (offset + 30 > bytes.length || view.getUint32(offset, true) !== 0x04034b50) {
    throw new OfficeFormatError("That Office file is damaged (corrupt zip entry). Re-save it and try again.");
  }
  const nameLength = view.getUint16(offset + 26, true);
  const extraLength = view.getUint16(offset + 28, true);
  // Local header must name the same part as the central directory;
  // a mismatch is how a crafted archive smuggles one part as another.
  const localName = new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameLength));
  if (localName !== entry.name) {
    throw new OfficeFormatError("That Office file is damaged (zip entry name mismatch). Re-save it and try again.");
  }
  const dataStart = offset + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.length) {
    throw new OfficeFormatError("That Office file is damaged (truncated zip entry). Re-save it and try again.");
  }
  const compressed = bytes.subarray(dataStart, dataEnd);
  let inflated: Uint8Array;
  if (entry.method === 0) {
    inflated = compressed.slice();
  } else if (entry.method === 8) {
    // Cap allocation at declared+1 AND the aggregate budget left:
    // a lying header (declared small, actual huge) errors here
    // instead of allocating the bomb.
    if (entry.uncompressedSize > budget.inflatedRemaining()) {
      throw new DocumentBudgetError(
        "That document is too large or complex for Colosseum to convert safely. Split it into smaller files and try again — no credits were charged.",
      );
    }
    const cap = Math.min(entry.uncompressedSize + 1, MAX_ENTRY_UNCOMPRESSED + 1);
    try {
      inflated = inflateRawSync(compressed, { maxOutputLength: cap });
    } catch {
      throw new OfficeFormatError("That Office file is damaged or expands beyond its declared size, so Colosseum refused it. Re-save it and try again.");
    }
  } else {
    throw new OfficeFormatError("That Office file uses a compression method Colosseum doesn’t read. Re-save it as a standard .pptx/.xlsx.");
  }
  // Actual size must equal declared size exactly, and CRC must match:
  // declared zip sizes are never trusted on their own (Stage 6).
  if (inflated.length !== entry.uncompressedSize || crc32(inflated) !== entry.crc32) {
    throw new OfficeFormatError("That Office file is damaged (a part’s contents don’t match its zip directory). Re-save it and try again.");
  }
  budget.consumeInflated(inflated.length);
  return inflated;
}

/* ------------------------------------------------------------------ */
/* Minimal, safe XML parser                                            */
/* ------------------------------------------------------------------ */

type XmlNode = {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
};

function decodeEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (whole, entity: string) => {
    switch (entity) {
      case "amp": return "&";
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return '"';
      case "apos": return "'";
      default: {
        const code = entity.startsWith("#x") ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
    }
  });
}

function parseXml(xml: string, partName: string, budget: ExtractionBudget): XmlNode {
  // XXE / entity-expansion guard: Office parts never need a DOCTYPE.
  if (/<!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml)) {
    throw new OfficeFormatError(`That file declares XML entities in ${partName}, which Colosseum refuses for safety.`);
  }
  budget.consumeText(xml.length);
  const root: XmlNode = { tag: "#root", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  let nodes = 0;
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) {
      stack[stack.length - 1].text += decodeEntities(xml.slice(i));
      break;
    }
    if (lt > i) stack[stack.length - 1].text += decodeEntities(xml.slice(i, lt));
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      stack[stack.length - 1].text += end === -1 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      i = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end === -1 ? xml.length : end + 2;
      continue;
    }
    const gt = xml.indexOf(">", lt);
    if (gt === -1) break;
    const inside = xml.slice(lt + 1, gt);
    i = gt + 1;
    if (inside.startsWith("/")) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const selfClosing = inside.endsWith("/");
    const body = selfClosing ? inside.slice(0, -1) : inside;
    const spaceAt = body.search(/\s/);
    const tag = (spaceAt === -1 ? body : body.slice(0, spaceAt)).trim();
    if (!tag) continue;
    nodes += 1;
    // Aggregate node budget across ALL parts, checked in batches so
    // the hot loop stays cheap; depth is a hard nesting cap.
    if (nodes % 4096 === 0) { budget.consumeXmlNodes(4096); budget.checkTime(); }
    if (stack.length > MAX_XML_DEPTH) throw new OfficeFormatError("That file’s XML is nested too deeply for Colosseum to convert safely.");
    const attrs: Record<string, string> = {};
    if (spaceAt !== -1) {
      const attrPattern = /([A-Za-z0-9_:.-]+)\s*=\s*"([^"]*)"|([A-Za-z0-9_:.-]+)\s*=\s*'([^']*)'/g;
      let match: RegExpExecArray | null;
      const attrText = body.slice(spaceAt);
      let attrCount = 0;
      while ((match = attrPattern.exec(attrText)) !== null) {
        attrCount += 1;
        if (attrCount > MAX_XML_ATTRS_PER_NODE) {
          throw new OfficeFormatError("That file’s XML is too complex for Colosseum to convert safely.");
        }
        attrs[match[1] ?? match[3]] = decodeEntities(match[2] ?? match[4] ?? "");
      }
    }
    const node: XmlNode = { tag, attrs, children: [], text: "" };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
  }
  budget.consumeXmlNodes(nodes % 4096);
  return root;
}

function localName(tag: string): string {
  const colon = tag.lastIndexOf(":");
  return colon === -1 ? tag : tag.slice(colon + 1);
}

function childrenNamed(node: XmlNode, name: string): XmlNode[] {
  return node.children.filter((child) => localName(child.tag) === name);
}

function childNamed(node: XmlNode, name: string): XmlNode | undefined {
  return node.children.find((child) => localName(child.tag) === name);
}

function descendantsNamed(node: XmlNode, name: string, out: XmlNode[] = []): XmlNode[] {
  for (const child of node.children) {
    if (localName(child.tag) === name) out.push(child);
    descendantsNamed(child, name, out);
  }
  return out;
}

/** All text under a node, in document order (runs joined, breaks kept). */
function textOf(node: XmlNode): string {
  let out = node.text;
  for (const child of node.children) {
    if (localName(child.tag) === "br") out += "\n";
    else out += textOf(child);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Package validation                                                  */
/* ------------------------------------------------------------------ */

type OfficePackage = {
  entries: Map<string, ZipEntry>;
  bytes: Uint8Array;
  budget: ExtractionBudget;
  readText(name: string): string | null;
  readXml(name: string): XmlNode | null;
};

const MAIN_PART: Record<"pptx" | "xlsx", { part: string; contentType: string }> = {
  pptx: {
    part: "ppt/presentation.xml",
    contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
  },
  xlsx: {
    part: "xl/workbook.xml",
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
  },
};

/**
 * Open and validate an Office package: zip magic, [Content_Types].xml
 * declaring the right main part, the main part present, and no macro
 * payload hiding under a .pptx/.xlsx name.
 */
export function openOfficePackage(
  bytes: Uint8Array,
  kind: "pptx" | "xlsx",
  budget: ExtractionBudget = new ExtractionBudget(),
): OfficePackage {
  const directory = readZipDirectory(bytes);
  const entries = new Map<string, ZipEntry>();
  for (const entry of directory) {
    const key = entry.name.replace(/\\/g, "/");
    // Duplicate part names: last-wins would let a crafted second copy
    // shadow the validated first one. Refuse the package.
    if (entries.has(key)) {
      throw new OfficeFormatError("That Office file is damaged (duplicate parts inside). Re-save it and try again.");
    }
    entries.set(key, entry);
  }
  const label = kind === "pptx" ? "PowerPoint (PPTX)" : "Excel (XLSX)";

  for (const name of entries.keys()) {
    if (/(^|\/)vbaProject\.bin$/i.test(name) || /(^|\/)macros?\//i.test(name)) {
      throw new OfficeFormatError("That file contains macros, which Colosseum never runs or accepts. Save a macro-free .pptx/.xlsx copy and try again.");
    }
  }
  // Cache decoded parts: relationships/slides may be re-read, and
  // re-inflating would double-count (and double-spend) the budget.
  const textCache = new Map<string, string>();
  const readText = (name: string): string | null => {
    const cached = textCache.get(name);
    if (cached !== undefined) return cached;
    const entry = entries.get(name);
    if (!entry) return null;
    budget.checkTime();
    const text = new TextDecoder("utf-8", { fatal: false }).decode(readZipEntry(bytes, entry, budget));
    textCache.set(name, text);
    return text;
  };
  const contentTypes = readText("[Content_Types].xml");
  if (!contentTypes) {
    throw new OfficeFormatError(`That file isn’t a real ${label} file (no [Content_Types].xml inside). Re-save it from PowerPoint/Excel or LibreOffice.`);
  }
  if (/macroEnabled/i.test(contentTypes)) {
    throw new OfficeFormatError("That file is a macro-enabled Office file renamed to .pptx/.xlsx. Colosseum never runs macros — save a macro-free copy.");
  }
  if (!contentTypes.includes(MAIN_PART[kind].contentType)) {
    throw new OfficeFormatError(`That file isn’t a real ${label} file (its contents declare a different document type).`);
  }
  if (!entries.has(MAIN_PART[kind].part)) {
    throw new OfficeFormatError(`That ${label} file is damaged (its main part is missing). Re-save it and try again.`);
  }
  return {
    entries,
    bytes,
    budget,
    readText,
    readXml(name: string) {
      const text = readText(name);
      return text === null ? null : parseXml(text, name, budget);
    },
  };
}

/** Relationships of a part: Id -> { target, type, external }. */
function relationships(pkg: OfficePackage, partName: string): Map<string, { target: string; type: string; external: boolean }> {
  const slash = partName.lastIndexOf("/");
  const relsName = slash === -1
    ? `_rels/${partName}.rels`
    : `${partName.slice(0, slash)}/_rels/${partName.slice(slash + 1)}.rels`;
  const root = pkg.readXml(relsName);
  const out = new Map<string, { target: string; type: string; external: boolean }>();
  if (!root) return out;
  for (const rel of descendantsNamed(root, "Relationship")) {
    const id = rel.attrs.Id;
    if (!id) continue;
    out.set(id, {
      target: rel.attrs.Target ?? "",
      type: rel.attrs.Type ?? "",
      external: rel.attrs.TargetMode === "External",
    });
  }
  return out;
}

/** Resolve a relationship target against its source part's folder. */
function resolveTarget(sourcePart: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const folder = sourcePart.includes("/") ? sourcePart.slice(0, sourcePart.lastIndexOf("/")) : "";
  const parts = (folder ? folder.split("/") : []).concat(target.split("/"));
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === "..") resolved.pop();
    else if (part && part !== ".") resolved.push(part);
  }
  return resolved.join("/");
}

/* ------------------------------------------------------------------ */
/* PPTX                                                                */
/* ------------------------------------------------------------------ */

function paragraphText(paragraph: XmlNode): string {
  // a:p holds a:r runs (a:t text), a:br breaks and a:fld fields.
  let out = "";
  for (const child of paragraph.children) {
    const name = localName(child.tag);
    if (name === "r" || name === "fld") out += textOf(child);
    else if (name === "br") out += "\n";
  }
  return out.replace(/[ \t]+/g, " ").trim();
}

function shapeParagraphs(shape: XmlNode): { text: string; level: number }[] {
  const txBody = descendantsNamed(shape, "txBody")[0];
  if (!txBody) return [];
  return childrenNamed(txBody, "p")
    .map((paragraph) => {
      const pPr = childNamed(paragraph, "pPr");
      const level = Math.min(6, Math.max(0, Number(pPr?.attrs.lvl ?? 0) || 0));
      return { text: paragraphText(paragraph), level };
    })
    .filter((paragraph) => paragraph.text);
}

function placeholderType(shape: XmlNode): string {
  const ph = descendantsNamed(shape, "ph")[0];
  return ph?.attrs.type ?? "";
}

function tableMarkdown(table: XmlNode): string {
  const rows = childrenNamed(table, "tr").slice(0, MAX_TABLE_ROWS).map((row) =>
    childrenNamed(row, "tc").slice(0, MAX_TABLE_COLS).map((cell) =>
      descendantsNamed(cell, "p").map(paragraphText).filter(Boolean).join(" ").replace(/\|/g, "\\|").slice(0, MAX_CELL_CHARS),
    ),
  ).filter((row) => row.some((cell) => cell));
  if (!rows.length) return "";
  const cols = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const pad = (row: string[]) => Array.from({ length: cols }, (_, i) => row[i] ?? "");
  const lines = [
    `| ${pad(rows[0]).join(" | ")} |`,
    `| ${Array.from({ length: cols }, () => "---").join(" | ")} |`,
    ...rows.slice(1).map((row) => `| ${pad(row).join(" | ")} |`),
  ];
  return lines.join("\n");
}

/** Walk a slide's shape tree in reading (document) order. */
function slideBlocks(node: XmlNode, warnings: string[]): { title: string; blocks: string[] } {
  let title = "";
  const blocks: string[] = [];
  const visit = (current: XmlNode) => {
    for (const child of current.children) {
      const name = localName(child.tag);
      if (name === "grpSp") { visit(child); continue; }
      if (name === "sp" || name === "cxnSp") {
        const paragraphs = shapeParagraphs(child);
        if (!paragraphs.length) continue;
        const type = placeholderType(child);
        if ((type === "title" || type === "ctrTitle") && !title) {
          title = paragraphs.map((p) => p.text).join(" ");
          continue;
        }
        if (type === "subTitle") {
          blocks.push(`*${paragraphs.map((p) => p.text).join(" ")}*`);
          continue;
        }
        // Bullet hierarchy: level 0 paragraphs are bullets, deeper
        // levels indent. A lone level-0 paragraph in a text box reads
        // as prose, not a one-item list.
        if (paragraphs.length === 1 && paragraphs[0].level === 0) {
          blocks.push(paragraphs[0].text);
        } else {
          blocks.push(paragraphs.map((p) => `${"  ".repeat(p.level)}- ${p.text}`).join("\n"));
        }
        continue;
      }
      if (name === "pic") {
        const cNvPr = descendantsNamed(child, "cNvPr")[0];
        const alt = (cNvPr?.attrs.descr ?? "").trim();
        const picName = (cNvPr?.attrs.name ?? "").trim();
        blocks.push(alt
          ? `[Image: ${alt}]`
          : `[Image${picName ? `: ${picName}` : ""} — no alt text in the file; the picture itself is in your original PPTX]`);
        if (!alt && warnings.length < 20) warnings.push("A slide image has no alt text, so only a placeholder is in the markdown.");
        continue;
      }
      if (name === "graphicFrame") {
        const table = descendantsNamed(child, "tbl")[0];
        if (table) {
          const markdown = tableMarkdown(table);
          if (markdown) blocks.push(markdown);
        } else {
          const cNvPr = descendantsNamed(child, "cNvPr")[0];
          const alt = (cNvPr?.attrs.descr ?? "").trim();
          blocks.push(`[Chart/diagram${alt ? `: ${alt}` : ""} — its data labels are not extracted in this version; see the original PPTX]`);
          if (warnings.length < 20) warnings.push("A chart or diagram is represented by a placeholder; its data was not extracted.");
        }
        continue;
      }
      // Any other container (sld, cSld, spTree, grpSpPr wrappers…)
      // is walked in document order; shapes above are terminal.
      visit(child);
    }
  };
  visit(node);
  return { title, blocks };
}

function notesText(pkg: OfficePackage, slidePart: string): string {
  const rels = relationships(pkg, slidePart);
  for (const rel of rels.values()) {
    if (!rel.external && /notesSlide/i.test(rel.type)) {
      const root = pkg.readXml(resolveTarget(slidePart, rel.target));
      if (!root) return "";
      const { blocks } = slideBlocks(root, []);
      // Drop the slide-number placeholder text if present.
      return blocks.filter((block) => !/^\d+$/.test(block.trim())).join("\n\n");
    }
  }
  return "";
}

export type OfficeExtraction = {
  markdown: string;
  /** Slides (pptx) or sheets (xlsx) — the sizing unit, like PDF pages. */
  units: number;
  unitKind: "slide" | "sheet";
  confidence: number;
  quality: ReturnType<typeof markdownQuality>;
  warnings: string[];
  documentMarkdown: DocumentMarkdown;
};

function finishExtraction(input: {
  kind: "pptx" | "xlsx";
  markdown: string;
  units: number;
  unitKind: "slide" | "sheet";
  confidence: number;
  warnings: string[];
  now: string;
}): OfficeExtraction {
  const capped = input.markdown.slice(0, MAX_DOCUMENT_MARKDOWN_CHARS);
  const warnings = [...new Set(input.warnings)].slice(0, 8);
  if (capped.length < input.markdown.length) {
    warnings.push(`Markdown was capped at ${MAX_DOCUMENT_MARKDOWN_CHARS.toLocaleString()} characters; the original file keeps everything.`);
  }
  const confidence = Math.round(Math.min(0.98, Math.max(0, input.confidence)) * 100) / 100;
  const quality = markdownQuality(capped, confidence);
  return {
    markdown: capped,
    units: input.units,
    unitKind: input.unitKind,
    confidence,
    quality,
    warnings,
    documentMarkdown: {
      markdown: capped,
      source: input.kind,
      kind: input.kind === "xlsx" ? "table" : "mixed",
      confidence,
      tokenEstimate: estimateTextTokens(capped),
      // Source-route comparison: a slide/sheet sent as media would
      // cost roughly a PDF page tile each (labelled estimate).
      sourceTokenEstimate: Math.max(1, input.units) * 258,
      pages: input.units,
      units: input.units,
      unitKind: input.unitKind,
      warnings,
      updatedAt: input.now,
    },
  };
}

export function extractPptxMarkdown(
  bytes: Uint8Array,
  now: string = new Date().toISOString(),
  budget: ExtractionBudget = new ExtractionBudget(),
): OfficeExtraction {
  const pkg = openOfficePackage(bytes, "pptx", budget);
  const warnings: string[] = [];

  // Slide order comes from presentation.xml's sldIdLst via rels —
  // file names (slide1, slide2…) do NOT guarantee presentation order.
  const presentation = pkg.readXml(MAIN_PART.pptx.part);
  const rels = relationships(pkg, MAIN_PART.pptx.part);
  let slideParts: string[] = [];
  if (presentation) {
    for (const sldId of descendantsNamed(presentation, "sldId")) {
      const relId = sldId.attrs["r:id"] ?? sldId.attrs.id ?? "";
      const rel = rels.get(relId);
      if (rel && !rel.external) slideParts.push(resolveTarget(MAIN_PART.pptx.part, rel.target));
      else if (rel?.external) warnings.push("A slide linked from outside the file was skipped (Colosseum never fetches external content).");
    }
  }
  if (!slideParts.length) {
    slideParts = [...pkg.entries.keys()]
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }
  if (!slideParts.length) throw new OfficeFormatError("That PowerPoint file contains no slides Colosseum could read.");
  const totalSlides = slideParts.length;
  if (totalSlides > MAX_SLIDES) {
    warnings.push(`Only the first ${MAX_SLIDES} of ${totalSlides} slides were converted.`);
    slideParts = slideParts.slice(0, MAX_SLIDES);
  }

  const sections: string[] = [];
  let textChars = 0;
  let markdownChars = 0;
  let markdownTruncated = false;
  slideParts.forEach((part, index) => {
    budget.checkTime();
    // Stop accumulating once past the stored-markdown cap: building
    // megabytes of markdown only to slice 150k is the memory bug.
    if (markdownChars > MAX_DOCUMENT_MARKDOWN_CHARS) { markdownTruncated = true; return; }
    const root = pkg.readXml(part);
    if (!root) {
      sections.push(`## Slide ${index + 1}\n\n[This slide could not be read.]`);
      warnings.push(`Slide ${index + 1} could not be read.`);
      return;
    }
    const { title, blocks } = slideBlocks(root, warnings);
    textChars += title.length + blocks.join(" ").length;
    const heading = title ? `## Slide ${index + 1}: ${title}` : `## Slide ${index + 1}`;
    const body = blocks.length ? blocks.join("\n\n") : "[No text on this slide — it may be a full-slide image. See the original PPTX.]";
    const notes = notesText(pkg, part);
    const section = [heading, "", body, ...(notes ? ["", `**Speaker notes:** ${notes}`] : [])].join("\n");
    markdownChars += section.length;
    sections.push(section);
  });
  if (markdownTruncated) warnings.push("Markdown reached Colosseum’s storage cap; later slides are in the original file only.");

  const markdown = `${sections.join("\n\n")}\n`;
  const charsPerSlide = textChars / Math.max(1, slideParts.length);
  let confidence = charsPerSlide >= 200 ? 0.95 : charsPerSlide >= 80 ? 0.88 : charsPerSlide >= 30 ? 0.7 : charsPerSlide > 0 ? 0.45 : 0.1;
  if (warnings.some((warning) => warning.includes("placeholder"))) confidence = Math.min(confidence, 0.8);
  return finishExtraction({ kind: "pptx", markdown, units: totalSlides, unitKind: "slide", confidence, warnings, now });
}

/* ------------------------------------------------------------------ */
/* XLSX                                                                */
/* ------------------------------------------------------------------ */

function columnIndex(cellRef: string): number {
  const letters = /^[A-Z]+/i.exec(cellRef)?.[0] ?? "";
  let index = 0;
  for (const letter of letters.toUpperCase()) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

function columnName(index: number): string {
  let name = "";
  let value = index + 1;
  while (value > 0) {
    const remainder = (value - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 57]);

function styleFormats(pkg: OfficePackage): { isDate: boolean; isPercent: boolean }[] {
  const root = pkg.readXml("xl/styles.xml");
  if (!root) return [];
  const custom = new Map<number, string>();
  for (const numFmt of descendantsNamed(root, "numFmt")) {
    custom.set(Number(numFmt.attrs.numFmtId), numFmt.attrs.formatCode ?? "");
  }
  const cellXfs = descendantsNamed(root, "cellXfs")[0];
  if (!cellXfs) return [];
  return childrenNamed(cellXfs, "xf").map((xf) => {
    const id = Number(xf.attrs.numFmtId ?? 0);
    const code = custom.get(id) ?? "";
    const codeNoQuotes = code.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "");
    return {
      isDate: BUILTIN_DATE_FORMATS.has(id) || /(^|[^a-z])[ymdhHs]([^a-z]|$)/i.test(codeNoQuotes) && /[ymd]/i.test(codeNoQuotes),
      isPercent: code.includes("%") || id === 9 || id === 10,
    };
  });
}

function excelSerialToIso(serial: number): string {
  // 1900 date system, epoch 1899-12-30 absorbs Excel's fake 1900-02-29
  // for serials after it (every real date a student will meet).
  const ms = Math.round((serial - 25569) * 86_400_000);
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return String(serial);
  const iso = date.toISOString();
  return serial % 1 === 0 ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Number.isInteger(value)) return value.toLocaleString("en-US");
  return String(Math.round(value * 1e10) / 1e10);
}

export function extractXlsxMarkdown(
  bytes: Uint8Array,
  now: string = new Date().toISOString(),
  budget: ExtractionBudget = new ExtractionBudget(),
): OfficeExtraction {
  const pkg = openOfficePackage(bytes, "xlsx", budget);
  const warnings: string[] = [];

  const sharedStrings: string[] = [];
  const sharedRoot = pkg.readXml("xl/sharedStrings.xml");
  if (sharedRoot) {
    for (const si of childrenNamed(sharedRoot.children[0] ?? sharedRoot, "si")) {
      if (sharedStrings.length >= MAX_SHARED_STRINGS) {
        warnings.push("That workbook has more shared text than Colosseum converts; some cell text may be missing.");
        break;
      }
      sharedStrings.push(descendantsNamed(si, "t").map((t) => t.text).join("").slice(0, MAX_CELL_CHARS));
    }
  }
  const formats = styleFormats(pkg);

  const workbook = pkg.readXml(MAIN_PART.xlsx.part);
  const rels = relationships(pkg, MAIN_PART.xlsx.part);
  type SheetRef = { name: string; part: string; state: string };
  const sheets: SheetRef[] = [];
  if (workbook) {
    for (const sheet of descendantsNamed(workbook, "sheet")) {
      const relId = sheet.attrs["r:id"] ?? sheet.attrs.id ?? "";
      const rel = rels.get(relId);
      if (rel?.external) {
        warnings.push(`Sheet “${sheet.attrs.name ?? "?"}” is linked from outside the file and was skipped (Colosseum never fetches external content).`);
        continue;
      }
      if (rel) sheets.push({ name: sheet.attrs.name ?? `Sheet ${sheets.length + 1}`, part: resolveTarget(MAIN_PART.xlsx.part, rel.target), state: sheet.attrs.state ?? "visible" });
    }
  }
  if (!sheets.length) throw new OfficeFormatError("That Excel file contains no sheets Colosseum could read.");
  const totalSheets = sheets.length;
  const visibleSheets = sheets.slice(0, MAX_SHEETS);
  if (totalSheets > MAX_SHEETS) warnings.push(`Only the first ${MAX_SHEETS} of ${totalSheets} sheets were converted.`);

  const sections: string[] = [];
  let filledCells = 0;
  let totalCells = 0;

  let xlsxMarkdownChars = 0;
  for (const sheet of visibleSheets) {
    budget.checkTime();
    if (xlsxMarkdownChars > MAX_DOCUMENT_MARKDOWN_CHARS) {
      warnings.push("Markdown reached Colosseum’s storage cap; later sheets are in the original file only.");
      break;
    }
    const root = pkg.readXml(sheet.part);
    const heading = `## Sheet: ${sheet.name}${sheet.state !== "visible" ? ` (${sheet.state} sheet)` : ""}`;
    if (!root) {
      sections.push(`${heading}\n\n[This sheet could not be read.]`); xlsxMarkdownChars += heading.length + 32;
      warnings.push(`Sheet “${sheet.name}” could not be read.`);
      continue;
    }
    const sheetData = descendantsNamed(root, "sheetData")[0];
    const rowNodes = sheetData ? childrenNamed(sheetData, "row") : [];

    // First pass: cell values into a sparse grid keyed by row/col.
    const grid = new Map<string, string>();
    let maxRow = 0;
    let maxCol = 0;
    budget.checkTime();
    for (const row of rowNodes) {
      for (const cell of childrenNamed(row, "c")) {
        const ref = cell.attrs.r ?? "";
        const col = columnIndex(ref);
        const rowNumber = Number(/\d+$/.exec(ref)?.[0] ?? row.attrs.r ?? 0);
        if (col < 0 || !rowNumber) continue;
        const type = cell.attrs.t ?? "n";
        const formula = childNamed(cell, "f");
        const valueNode = childNamed(cell, "v");
        const rawValue = valueNode ? textOf(valueNode).trim() : "";
        let display = "";
        if (type === "s") {
          display = sharedStrings[Number(rawValue)] ?? "";
        } else if (type === "inlineStr") {
          const is = childNamed(cell, "is");
          display = is ? descendantsNamed(is, "t").map((t) => t.text).join("") : "";
        } else if (type === "str" || type === "e") {
          display = rawValue;
        } else if (type === "b") {
          display = rawValue === "1" ? "TRUE" : "FALSE";
        } else if (rawValue !== "") {
          const numeric = Number(rawValue);
          const format = formats[Number(cell.attrs.s ?? -1)];
          if (Number.isFinite(numeric) && format?.isDate) display = excelSerialToIso(numeric);
          else if (Number.isFinite(numeric) && format?.isPercent) display = `${formatNumber(Math.round(numeric * 10000) / 100)}%`;
          else display = Number.isFinite(numeric) ? formatNumber(numeric) : rawValue;
        }
        if (formula) {
          const formulaText = textOf(formula).trim();
          // Cached value + formula: the student sees both what Excel
          // last calculated and how. Macros/formulas never execute.
          display = display
            ? `${display} (=${formulaText})`
            : `=${formulaText} (no cached value — open in Excel to calculate)`;
          if (!rawValue) warnings.push("Some formula cells have no cached value; the formula is shown instead.");
        }
        if (!display) continue;
        maxRow = Math.max(maxRow, rowNumber);
        maxCol = Math.max(maxCol, col);
        filledCells += 1;
        // Only the shown window is retained: a sheet claiming a
        // million filled rows must not build a million-entry grid
        // before the truncation caps apply (Stage 6).
        if (rowNumber <= MAX_SHEET_ROWS && col < MAX_SHEET_COLS) {
          grid.set(`${rowNumber}:${col}`, display.replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|").slice(0, MAX_CELL_CHARS));
        }
      }
    }

    const merges: string[] = [];
    let mergeTotal = 0;
    for (const merge of descendantsNamed(root, "mergeCell")) {
      if (!merge.attrs.ref) continue;
      mergeTotal += 1;
      if (merges.length < 20) merges.push(merge.attrs.ref);
    }

    if (!grid.size) {
      sections.push(`${heading}\n\n[This sheet is empty.]`); xlsxMarkdownChars += heading.length + 24;
      continue;
    }
    const shownRows = Math.min(maxRow, MAX_SHEET_ROWS);
    const shownCols = Math.min(maxCol + 1, MAX_SHEET_COLS);
    totalCells += shownRows * shownCols;
    const lines: string[] = [heading, ""];
    if (maxRow > MAX_SHEET_ROWS || maxCol + 1 > MAX_SHEET_COLS) {
      const note = `Warning: truncated — showing the first ${shownRows.toLocaleString()} of ${maxRow.toLocaleString()} rows and ${shownCols} of ${maxCol + 1} columns. The original XLSX keeps everything; split the sheet to convert the rest.`;
      lines.push(`> ${note}`, "");
      warnings.push(`Sheet “${sheet.name}” was truncated in the markdown (${shownRows}/${maxRow} rows, ${shownCols}/${maxCol + 1} columns).`);
    }
    // Header row = first used row; if it is mostly empty, synthesise
    // column letters so the markdown table stays valid.
    const headerCells = Array.from({ length: shownCols }, (_, col) => grid.get(`1:${col}`) ?? "");
    const useFirstRowAsHeader = headerCells.filter(Boolean).length >= Math.max(1, shownCols / 3);
    const header = useFirstRowAsHeader ? headerCells : Array.from({ length: shownCols }, (_, col) => columnName(col));
    lines.push(`| ${header.join(" | ")} |`);
    lines.push(`| ${Array.from({ length: shownCols }, () => "---").join(" | ")} |`);
    for (let rowNumber = useFirstRowAsHeader ? 2 : 1; rowNumber <= shownRows; rowNumber += 1) {
      const cells = Array.from({ length: shownCols }, (_, col) => grid.get(`${rowNumber}:${col}`) ?? "");
      if (cells.some(Boolean)) lines.push(`| ${cells.join(" | ")} |`);
    }
    if (merges.length) {
      lines.push("", `Merged cells: ${merges.join(", ")}${mergeTotal > merges.length ? `, and ${mergeTotal - merges.length} more` : ""} (value shown in the top-left cell).`);
    }
    const sectionText = lines.join("\n");
    xlsxMarkdownChars += sectionText.length;
    sections.push(sectionText);
  }

  const markdown = `${sections.join("\n\n")}\n`;
  const density = totalCells > 0 ? filledCells / totalCells : 0;
  let confidence = filledCells >= 50 ? 0.95 : filledCells >= 15 ? 0.88 : filledCells >= 5 ? 0.7 : filledCells > 0 ? 0.45 : 0.1;
  if (density < 0.05 && filledCells > 0) confidence = Math.min(confidence, 0.75);
  return finishExtraction({ kind: "xlsx", markdown, units: totalSheets, unitKind: "sheet", confidence, warnings, now });
}

/** Dispatch by kind; PDF keeps its own extractor. */
export function extractOfficeMarkdown(
  kind: DocumentFileKind,
  bytes: Uint8Array,
  now?: string,
  budget: ExtractionBudget = new ExtractionBudget(),
): OfficeExtraction {
  if (kind === "pptx") return extractPptxMarkdown(bytes, now, budget);
  if (kind === "xlsx") return extractXlsxMarkdown(bytes, now, budget);
  throw new OfficeFormatError("PDFs use the PDF extractor, not the Office extractor.");
}

/**
 * Effective sizing units for study-set/textbook tiers: slides/sheets
 * count like PDF pages, with a content-density floor so a dense
 * 3-sheet workbook (or 10 packed slides) is not sized like a handout.
 * ~4,000 markdown characters ≈ one page of study material.
 */
export function effectiveDocumentUnits(units: number, markdownChars: number): number {
  return Math.max(1, units, Math.min(200, Math.ceil(markdownChars / 4000)));
}
