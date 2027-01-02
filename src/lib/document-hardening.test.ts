import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { deflateRawSync, deflateSync } from "node:zlib";
import { generationSource } from "./document-generation-server";
import { MAX_DOCUMENT_MARKDOWN_CHARS } from "./document-markdown";
import { DocumentBudgetError, ExtractionBudget } from "./extraction-budget-server";
import { imageDimensions, validatePhotoHeader } from "./image-dimensions";
import { crc32, extractOfficeMarkdown, extractPptxMarkdown, extractXlsxMarkdown } from "./office-markdown-server";
import { extractPdfMarkdown } from "./pdf-markdown-server";

/* Adversarial fixtures generated in-test (Stage 6): lying zip
 * headers, duplicate parts, entity expansion, deep nesting, huge
 * grids, PDF stream bombs, photo header bombs. No binary blobs. */

type ZipEntrySpec = {
  name: string;
  data: string | Uint8Array;
  deflate?: boolean;
  declaredUncompressed?: number;
  crcOverride?: number;
};

function zip(entries: ZipEntrySpec[]): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const raw = typeof entry.data === "string" ? encoder.encode(entry.data) : entry.data;
    const stored = entry.deflate ? deflateRawSync(raw) : raw;
    const method = entry.deflate ? 8 : 0;
    const declared = entry.declaredUncompressed ?? raw.length;
    const crc = entry.crcOverride ?? crc32(raw);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(8, method, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, stored.length, true);
    local.setUint32(22, declared, true);
    local.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(local.buffer), name, stored);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(10, method, true);
    dir.setUint32(16, crc, true);
    dir.setUint32(20, stored.length, true);
    dir.setUint32(24, declared, true);
    dir.setUint16(28, name.length, true);
    dir.setUint32(42, offset, true);
    central.push(new Uint8Array(dir.buffer), name);
    offset += 30 + name.length + stored.length;
  }
  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, entries.length, true);
  eocd.setUint16(10, entries.length, true);
  eocd.setUint32(12, centralSize, true);
  eocd.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(eocd.buffer)];
  const out = new Uint8Array(all.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of all) { out.set(chunk, at); at += chunk.length; }
  return out;
}

const PPTX_TYPES = `<?xml version="1.0"?><Types><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`;
const XLSX_TYPES = `<?xml version="1.0"?><Types><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`;
const PRESENTATION = `<?xml version="1.0"?><p:presentation xmlns:p="urn:p" xmlns:r="urn:r"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`;
const PRES_RELS = `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="urn:slide" Target="slides/slide1.xml"/></Relationships>`;
const SLIDE = (body: string) =>
  `<?xml version="1.0"?><p:sld xmlns:p="urn:p" xmlns:a="urn:a"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;

function pptx(slideData: string | Uint8Array, slideOpts: Partial<ZipEntrySpec> = {}): Uint8Array {
  return zip([
    { name: "[Content_Types].xml", data: PPTX_TYPES },
    { name: "ppt/presentation.xml", data: PRESENTATION },
    { name: "ppt/_rels/presentation.xml.rels", data: PRES_RELS },
    { name: "ppt/slides/slide1.xml", data: slideData, ...slideOpts },
  ]);
}

test("lying zip header: declared small, actual inflated huge is refused", () => {
  const bomb = SLIDE("x".repeat(2_000_000));
  const bytes = pptx(bomb, { deflate: true, declaredUncompressed: 100 });
  assert.throws(() => extractPptxMarkdown(bytes), /expands beyond its declared size|damaged/);
});

test("actual size / CRC mismatch is refused even when sizes look plausible", () => {
  const bytes = pptx(SLIDE("hello world this is a slide with enough text"), { crcOverride: 0xdeadbeef });
  assert.throws(() => extractPptxMarkdown(bytes), /don’t match its zip directory/);
  const short = pptx(SLIDE("hello"), { declaredUncompressed: 999_999 });
  assert.throws(() => extractPptxMarkdown(short), /don’t match|expands beyond/);
});

test("duplicate part names and traversal names are refused", () => {
  const dup = zip([
    { name: "[Content_Types].xml", data: PPTX_TYPES },
    { name: "ppt/presentation.xml", data: PRESENTATION },
    { name: "ppt/presentation.xml", data: PRESENTATION },
  ]);
  assert.throws(() => extractPptxMarkdown(dup), /duplicate parts/);
  const traversal = zip([
    { name: "[Content_Types].xml", data: PPTX_TYPES },
    { name: "../ppt/presentation.xml", data: PRESENTATION },
  ]);
  assert.throws(() => extractPptxMarkdown(traversal), /damaged/);
});

test("aggregate inflated budget spans parts, not just per-entry caps", () => {
  const bytes = pptx(SLIDE("y".repeat(50_000)), { deflate: true });
  const budget = new ExtractionBudget({ maxInflatedBytes: 10_000 });
  assert.throws(
    () => extractOfficeMarkdown("pptx", bytes, undefined, budget),
    (error: unknown) => error instanceof DocumentBudgetError && /no credits were charged/.test(error.userMessage),
  );
});

test("entity expansion (billion laughs) and deep nesting are refused", () => {
  const laughs = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lollollollollollollollollollol">]><p:sld><p:cSld>&lol;</p:cSld></p:sld>`;
  assert.throws(() => extractPptxMarkdown(pptx(laughs)), /XML entities/);
  const deep = `<a>`.repeat(200) + "x" + `</a>`.repeat(200);
  assert.throws(() => extractPptxMarkdown(pptx(deep)), /nested too deeply/);
});

test("xlsx huge grid retains only the shown window, truncation explicit", () => {
  const rows: string[] = [];
  for (let r = 1; r <= 5_000; r += 1) {
    rows.push(`<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>row ${r} value</t></is></c><c r="ZZ${r}"><v>${r}</v></c></row>`);
  }
  const sheet = `<?xml version="1.0"?><worksheet><sheetData>${rows.join("")}</sheetData></worksheet>`;
  const bytes = zip([
    { name: "[Content_Types].xml", data: XLSX_TYPES },
    { name: "xl/workbook.xml", data: `<?xml version="1.0"?><workbook xmlns:r="urn:r"><sheets><sheet name="Big" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="urn:sheet" Target="worksheets/sheet1.xml"/></Relationships>` },
    { name: "xl/worksheets/sheet1.xml", data: sheet, deflate: true },
  ]);
  const result = extractXlsxMarkdown(bytes);
  assert.match(result.markdown, /truncated — showing the first 500 of 5,000 rows/);
  assert.ok(result.markdown.length <= MAX_DOCUMENT_MARKDOWN_CHARS);
  assert.ok(!result.markdown.includes("row 4999 value"), "rows past the window are not retained");
});

test("generationSource budget refusal is pre-charge shaped (ok:false, honest copy)", async () => {
  const bytes = pptx(SLIDE("z".repeat(3_000_000)), { deflate: true, declaredUncompressed: 10 });
  const source = await generationSource({ kind: "pptx", bytes });
  assert.equal(source.ok, false);
  if (!source.ok) assert.ok(source.status >= 400 && source.status < 500);
});

function makePdf(streams: string[], countOverride?: number): Uint8Array {
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  streams.forEach((stream, i) => {
    const compressed = deflateSync(Buffer.from(stream, "latin1"));
    parts.push(Buffer.from(`${3 + i} 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, "latin1"));
    parts.push(compressed);
    parts.push(Buffer.from("\nendstream\nendobj\n", "latin1"));
  });
  parts.push(Buffer.from(
    `2 0 obj\n<< /Type /Pages /Kids [] /Count ${countOverride ?? streams.length} >>\nendobj\n%%EOF`, "latin1",
  ));
  return Buffer.concat(parts);
}

test("pdf stream bomb: aggregate decompressed cap with honest warning", () => {
  const big = `BT /F1 11 Tf 72 720 Td (${"A".repeat(500)}) Tj ET\n`.repeat(40_000); // ~22 MB text
  const result = extractPdfMarkdown(makePdf([big, big]));
  assert.ok(result.markdown.length <= MAX_DOCUMENT_MARKDOWN_CHARS);
  assert.ok(result.warnings.length > 0, "truncation/cap is disclosed");
});

test("pdf crafted page count is clamped", () => {
  const result = extractPdfMarkdown(makePdf(["BT /F1 11 Tf 72 720 Td (Hello) Tj ET"], 999_999_999));
  assert.ok(result.pages <= 10_000);
});

test("photo header dimensions: PNG/JPEG/WebP parsed, bombs and lies refused", () => {
  const png = new Uint8Array(24);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  png.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  new DataView(png.buffer).setUint32(16, 1600);
  new DataView(png.buffer).setUint32(20, 1200);
  assert.deepEqual(imageDimensions(png, "image/png"), { width: 1600, height: 1200 });
  assert.equal(validatePhotoHeader(png, "image/png", { width: 1600, height: 1200 }).ok, true);
  assert.equal(validatePhotoHeader(png, "image/png", { width: 100, height: 100 }).ok, false);

  const bomb = new Uint8Array(png);
  new DataView(bomb.buffer).setUint32(16, 20_000);
  new DataView(bomb.buffer).setUint32(20, 20_000);
  const verdict = validatePhotoHeader(bomb, "image/png", { width: 20_000, height: 20_000 });
  assert.equal(verdict.ok, false);
  if (!verdict.ok) assert.match(verdict.error, /nothing was charged/);

  // Minimal JPEG: SOI, APP0, SOF0 800x600.
  const jpeg = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0x58, 0x03, 0x20, 0x01, 0x01, 0x11, 0x00,
  ]);
  assert.deepEqual(imageDimensions(jpeg, "image/jpeg"), { width: 800, height: 600 });

  const webp = new Uint8Array(30);
  webp.set([... "RIFF"].map((c) => c.charCodeAt(0)), 0);
  webp.set([... "WEBP"].map((c) => c.charCodeAt(0)), 8);
  webp.set([... "VP8X"].map((c) => c.charCodeAt(0)), 12);
  webp[24] = 0xff; webp[25] = 0x03; // width-1 = 1023
  webp[27] = 0xff; webp[28] = 0x01; // height-1 = 511
  assert.deepEqual(imageDimensions(webp, "image/webp"), { width: 1024, height: 512 });
});

test("offline store: list/plan/clear never load blobs (source pin)", () => {
  const source = readFileSync(new URL("./offline-documents.ts", import.meta.url), "utf8");
  assert.match(source, /META_STORE/);
  assert.match(source, /getAllKeys\(userKeyRange/);
  // The only getAll is on the metadata store.
  for (const match of source.matchAll(/getAll\(/g)) {
    const context = source.slice(Math.max(0, match.index - 60), match.index);
    assert.match(context, /META_STORE|listMeta|getAllKeys/, `blob getAll found near: ${context}`);
  }
  assert.ok(!/store\.getAll/.test(source));
});
