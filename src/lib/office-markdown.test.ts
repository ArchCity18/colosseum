import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { DOCUMENT_PRIVACY_COPY } from "./document-markdown";
import {
  DOCUMENT_ACCEPT,
  documentKindFromName,
  documentMagicMatches,
  validateDocumentCandidate,
} from "./document-types";
import { generationSource, parseStoredDocumentPath } from "./document-generation-server";
import {
  crc32,
  effectiveDocumentUnits,
  extractPptxMarkdown,
  extractXlsxMarkdown,
  OfficeFormatError,
} from "./office-markdown-server";
import { batchCreditTotal, planBatchWithinQuota, validateBatchFiles } from "./pdf-batch";
import { studySetSizeForPages } from "./study-set-size";
import { textbookPlanForPages } from "./textbook";

/* Minimal zip writer for fixtures (stored + deflated entries). */
function zip(entries: { name: string; data: string | Uint8Array; deflate?: boolean }[]): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const raw = typeof entry.data === "string" ? encoder.encode(entry.data) : entry.data;
    const stored = entry.deflate ? deflateRawSync(raw) : raw;
    const method = entry.deflate ? 8 : 0;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(8, method, true);
    local.setUint32(14, crc32(raw), true);
    local.setUint32(18, stored.length, true);
    local.setUint32(22, raw.length, true);
    local.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(local.buffer), name, stored);

    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(10, method, true);
    dir.setUint32(16, crc32(raw), true);
    dir.setUint32(20, stored.length, true);
    dir.setUint32(24, raw.length, true);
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

const PPTX_CONTENT_TYPES = `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`;
const XLSX_CONTENT_TYPES = `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`;

function slideXml(title: string, bullets: [string, number][], extra = ""): string {
  const paragraphs = bullets
    .map(([text, level]) => `<a:p><a:pPr lvl="${level}"/><a:r><a:t>${text}</a:t></a:r></a:p>`)
    .join("");
  return `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>
  <p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>
  <p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody>${paragraphs}</p:txBody></p:sp>
  ${extra}</p:spTree></p:cSld></p:sld>`;
}

function pptxFixture(): Uint8Array {
  const table = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Table"/></p:nvGraphicFramePr><a:graphic><a:graphicData><a:tbl>
    <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Stage</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>ATP</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
    <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Glycolysis</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>2 net</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
  </a:tbl></a:graphicData></a:graphic></p:graphicFrame>
  <p:pic><p:nvPicPr><p:cNvPr id="5" name="Mitochondrion diagram" descr="Diagram of a mitochondrion with labelled cristae"/></p:nvPicPr></p:pic>`;
  return zip([
    { name: "[Content_Types].xml", data: PPTX_CONTENT_TYPES },
    { name: "ppt/presentation.xml", data: `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>` },
    { name: "ppt/_rels/presentation.xml.rels", data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>` },
    // Presentation order is slide1 then slide2 via rels, even though
    // the sldIdLst lists rId2 first.
    { name: "ppt/slides/slide1.xml", data: slideXml("Cellular Respiration", [
      ["Glycolysis happens in the cytoplasm and needs no oxygen at all", 0],
      ["It splits one glucose into two pyruvate molecules", 1],
      ["Net gain is two ATP and two NADH per glucose molecule", 0],
    ], table), deflate: true },
    { name: "ppt/slides/_rels/slide1.xml.rels", data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>` },
    { name: "ppt/notesSlides/notesSlide1.xml", data: slideXml("", [["Remind students glycolysis is anaerobic and ancient, older than oxygen in the atmosphere.", 0]]) },
    { name: "ppt/slides/slide2.xml", data: slideXml("The Krebs Cycle", [
      ["Pyruvate enters the mitochondrial matrix and loses carbon dioxide", 0],
      ["Each turn produces three NADH, one FADH2 and one GTP for the cell", 0],
      ["The cycle turns twice per glucose because glycolysis made two pyruvate", 1],
      ["Oxygen is the final electron acceptor at the end of the electron transport chain, forming water", 0],
      ["Most ATP is made by oxidative phosphorylation as protons flow back through ATP synthase", 0],
    ]) },
    { name: "ppt/media/image1.png", data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
  ]);
}

function xlsxFixture(): Uint8Array {
  const shared = `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="6" uniqueCount="6"><si><t>Student</t></si><si><t>Score</t></si><si><t>Grade</t></si><si><t>Ama Serwaa</t></si><si><t>Kwame Mensah</t></si><si><t>Class results — Term 1</t></si></sst>`;
  const sheet1 = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="A1" t="s"><v>5</v></c></row>
    <row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="s"><v>1</v></c><c r="C2" t="s"><v>2</v></c><c r="D2" t="inlineStr"><is><t>Date</t></is></c></row>
    <row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>86</v></c><c r="C3" t="str"><f>IF(B3&gt;=80,"A","B")</f><v>A</v></c><c r="D3" s="1"><v>46023</v></c></row>
    <row r="4"><c r="A4" t="s"><v>4</v></c><c r="B4"><v>72.5</v></c><c r="C4" t="str"><f>IF(B4&gt;=80,"A","B")</f><v>B</v></c><c r="D4" s="1"><v>46024</v></c></row>
    <row r="5"><c r="A5" t="inlineStr"><is><t>Average</t></is></c><c r="B5"><f>AVERAGE(B3:B4)</f><v>79.25</v></c><c r="C5" s="2"><v>0.7925</v></c></row>
  </sheetData><mergeCells count="1"><mergeCell ref="A1:D1"/></mergeCells></worksheet>`;
  const sheet2 = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Topic</t></is></c><c r="B1" t="inlineStr"><is><t>Weight</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>Respiration</t></is></c><c r="B2"><v>40</v></c></row>
  </sheetData></worksheet>`;
  return zip([
    { name: "[Content_Types].xml", data: XLSX_CONTENT_TYPES },
    { name: "xl/workbook.xml", data: `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Results" sheetId="1" r:id="rId1"/><sheet name="Weights" sheetId="2" r:id="rId2"/></sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>` },
    { name: "xl/sharedStrings.xml", data: shared },
    { name: "xl/styles.xml", data: `<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/><xf numFmtId="10" applyNumberFormat="1"/></cellXfs></styleSheet>` },
    { name: "xl/worksheets/sheet1.xml", data: sheet1, deflate: true },
    { name: "xl/worksheets/sheet2.xml", data: sheet2 },
  ]);
}

test("document types: extension, MIME agreement, macro refusal, magic", () => {
  assert.equal(documentKindFromName("Lecture.PPTX"), "pptx");
  assert.equal(documentKindFromName("marks.xlsx"), "xlsx");
  assert.equal(documentKindFromName("notes.docx"), null);
  assert.match(DOCUMENT_ACCEPT, /\.pptx/);
  assert.match(DOCUMENT_ACCEPT, /\.xlsx/);
  assert.equal(validateDocumentCandidate({ name: "a.pptx", size: 10, type: "" }), null);
  assert.match(validateDocumentCandidate({ name: "a.pptx", size: 10, type: "application/pdf" }) ?? "", /different type/);
  assert.match(validateDocumentCandidate({ name: "a.pptm", size: 10 }) ?? "", /Macro-enabled/);
  assert.match(validateDocumentCandidate({ name: "a.xlsm", size: 10 }) ?? "", /never runs macros/);
  assert.match(validateDocumentCandidate({ name: "a.xlsx", size: 51 * 1024 * 1024 }) ?? "", /50 MB/);
  assert.equal(documentMagicMatches("pptx", new Uint8Array([0x50, 0x4b, 3, 4])), true);
  assert.equal(documentMagicMatches("xlsx", new TextEncoder().encode("%PDF-")), false);
  assert.equal(parseStoredDocumentPath("user-1/deck.pptx", "user-1")?.kind, "pptx");
  assert.equal(parseStoredDocumentPath("user-2/deck.pptx", "user-1"), null);
  assert.equal(parseStoredDocumentPath("user-1/deck.pptm", "user-1"), null);
});

test("pptx extraction: slide order, titles, bullet hierarchy, table, image alt, speaker notes", () => {
  const extraction = extractPptxMarkdown(pptxFixture(), "2026-12-29T00:00:00.000Z");
  assert.equal(extraction.units, 2);
  assert.equal(extraction.unitKind, "slide");
  assert.match(extraction.markdown, /## Slide 1: Cellular Respiration/);
  assert.match(extraction.markdown, /## Slide 2: The Krebs Cycle/);
  assert.ok(extraction.markdown.indexOf("Cellular Respiration") < extraction.markdown.indexOf("Krebs Cycle"));
  assert.match(extraction.markdown, /- Glycolysis happens/);
  assert.match(extraction.markdown, /\n {2}- It splits one glucose/);
  assert.match(extraction.markdown, /\| Stage \| ATP \|/);
  assert.match(extraction.markdown, /\| Glycolysis \| 2 net \|/);
  assert.match(extraction.markdown, /\[Image: Diagram of a mitochondrion with labelled cristae\]/);
  assert.match(extraction.markdown, /\*\*Speaker notes:\*\* Remind students glycolysis is anaerobic/);
  assert.equal(extraction.documentMarkdown.source, "pptx");
  assert.equal(extraction.documentMarkdown.units, 2);
});

test("xlsx extraction: sheets, shared strings, formulas with cached values, dates, percent, merges", () => {
  const extraction = extractXlsxMarkdown(xlsxFixture(), "2026-12-29T00:00:00.000Z");
  assert.equal(extraction.units, 2);
  assert.equal(extraction.unitKind, "sheet");
  assert.match(extraction.markdown, /## Sheet: Results/);
  assert.match(extraction.markdown, /## Sheet: Weights/);
  assert.match(extraction.markdown, /Class results — Term 1/);
  assert.match(extraction.markdown, /Ama Serwaa \| 86 \| A \(=IF\(B3>=80,"A","B"\)\) \| 2026-01-01/);
  assert.match(extraction.markdown, /79\.25 \(=AVERAGE\(B3:B4\)\)/);
  assert.match(extraction.markdown, /79\.25%/);
  assert.match(extraction.markdown, /Merged cells: A1:D1/);
  assert.equal(extraction.documentMarkdown.source, "xlsx");
  assert.equal(extraction.documentMarkdown.kind, "table");
});

test("xlsx truncation is explicit, never silent", () => {
  const rows = Array.from({ length: 520 }, (_, i) =>
    `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>Row ${i + 1} value</t></is></c><c r="B${i + 1}"><v>${i}</v></c></row>`).join("");
  const bytes = zip([
    { name: "[Content_Types].xml", data: XLSX_CONTENT_TYPES },
    { name: "xl/workbook.xml", data: `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Big" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>` },
    { name: "xl/worksheets/sheet1.xml", data: `<?xml version="1.0"?><worksheet><sheetData>${rows}</sheetData></worksheet>`, deflate: true },
  ]);
  const extraction = extractXlsxMarkdown(bytes);
  assert.match(extraction.markdown, /Warning: truncated — showing the first 500 of 520 rows/);
  assert.ok(extraction.warnings.some((warning) => warning.includes("truncated")));
});

test("malformed, macro, wrong-magic and XXE packages are rejected", () => {
  assert.throws(() => extractPptxMarkdown(new TextEncoder().encode("%PDF-1.7 not a zip")), OfficeFormatError);
  assert.throws(() => extractXlsxMarkdown(pptxFixture()), /different document type/);
  const macro = zip([
    { name: "[Content_Types].xml", data: PPTX_CONTENT_TYPES },
    { name: "ppt/presentation.xml", data: "<p:presentation/>" },
    { name: "ppt/vbaProject.bin", data: new Uint8Array([1, 2, 3]) },
  ]);
  assert.throws(() => extractPptxMarkdown(macro), /macros/);
  const xxe = zip([
    { name: "[Content_Types].xml", data: XLSX_CONTENT_TYPES },
    { name: "xl/workbook.xml", data: `<?xml version="1.0"?><!DOCTYPE workbook [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><workbook/>` },
  ]);
  assert.throws(() => extractXlsxMarkdown(xxe), /entities/);
  const noMain = zip([{ name: "[Content_Types].xml", data: PPTX_CONTENT_TYPES }]);
  assert.throws(() => extractPptxMarkdown(noMain), /main part is missing/);
});

test("zip-bomb ratio guard refuses before inflation", () => {
  const bomb = zip([
    { name: "[Content_Types].xml", data: XLSX_CONTENT_TYPES },
    { name: "xl/workbook.xml", data: "<workbook/>" },
    // 4 MB of zeros deflates to a few KB: ratio far beyond the guard.
    { name: "xl/worksheets/sheet1.xml", data: new Uint8Array(4 * 1024 * 1024), deflate: true },
  ]);
  assert.throws(() => extractXlsxMarkdown(bomb), /zip bomb/);
});

test("sizing tiers: slides/sheets count like pages, density floor applies", () => {
  assert.equal(studySetSizeForPages(20).flashcards, 18);
  assert.equal(textbookPlanForPages(20).wordTarget, 4500);
  assert.equal(effectiveDocumentUnits(2, 500), 2);
  assert.equal(effectiveDocumentUnits(2, 80_000), 20);
  assert.equal(effectiveDocumentUnits(300, 10), 300);
});

test("batch: mixed types accepted, duplicates by name and content hash, credits unchanged", () => {
  const { accepted, rejected } = validateBatchFiles([
    { name: "chapter.pdf", size: 100, type: "application/pdf", contentHash: "a" },
    { name: "slides.pptx", size: 100, contentHash: "b" },
    { name: "marks.xlsx", size: 100, contentHash: "c" },
    { name: "slides-copy.pptx", size: 100, contentHash: "b" },
    { name: "chapter.pdf", size: 100, contentHash: "d" },
    { name: "evil.pptm", size: 100, contentHash: "e" },
  ]);
  assert.deepEqual(accepted.map((file) => file.name), ["chapter.pdf", "slides.pptx", "marks.xlsx"]);
  assert.equal(rejected.length, 3);
  assert.match(rejected[0].reason, /same file contents/);
  assert.equal(batchCreditTotal(3, "study-set"), 3);
  assert.equal(batchCreditTotal(3, "textbook"), 6);
  assert.equal(batchCreditTotal(3, "library"), 0);
  assert.deepEqual(planBatchWithinQuota(10, "textbook", 12), {
    generateCount: 6, libraryOnlyCount: 4, creditsNeeded: 20, exceedsQuota: true,
  });
});

test("generation source: office markdown wins, weak office markdown refused pre-charge, PDF fallback kept", async () => {
  const good = await generationSource({ kind: "pptx", bytes: pptxFixture() });
  assert.equal(good.ok, true, JSON.stringify(good));
  if (good.ok) {
    assert.match(good.markdown ?? "", /Cellular Respiration/);
    assert.equal(good.unitKind, "slide");
  }
  const emptyDeck = zip([
    { name: "[Content_Types].xml", data: PPTX_CONTENT_TYPES },
    { name: "ppt/presentation.xml", data: `<?xml version="1.0"?><p:presentation xmlns:p="x" xmlns:r="y"><p:sldIdLst><p:sldId id="1" r:id="rId1"/></p:sldIdLst></p:presentation>` },
    { name: "ppt/_rels/presentation.xml.rels", data: `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="x/slide" Target="slides/slide1.xml"/></Relationships>` },
    { name: "ppt/slides/slide1.xml", data: slideXml("Hi", []) },
  ]);
  const weak = await generationSource({ kind: "pptx", bytes: emptyDeck });
  assert.equal(weak.ok, false);
  if (!weak.ok) {
    assert.equal(weak.status, 422);
    assert.match(weak.error, /No credits were charged/);
  }
  // Student-corrected markdown rescues a weak extraction.
  const corrected = await generationSource({
    kind: "pptx",
    bytes: emptyDeck,
    clientMarkdown: `# Corrected notes\n\n${"Photosynthesis converts light energy into chemical energy stored in glucose. ".repeat(12)}`,
    clientConfidence: 0.9,
  });
  assert.equal(corrected.ok, true);
  const pdf = await generationSource({ kind: "pdf", bytes: new TextEncoder().encode("%PDF-1.7 fake"), pdfUnits: 9, pdfUnitsEstimated: false });
  assert.equal(pdf.ok, true);
  if (pdf.ok) assert.equal(pdf.markdown, null); // caller falls back to Gemini PDF route
});

test("privacy pins: generation routes never reference Groq/Qwen/DeepSeek; copy states the boundary", () => {
  for (const route of ["study-set", "textbook", "document-markdown"]) {
    const source = readFileSync(new URL(`../app/api/${route}/route.ts`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /from "@\/lib\/groq|api\.groq\.com|deepseek\.com|dashscope/i, `${route} must stay Gemini-only`);
  }
  assert.match(DOCUMENT_PRIVACY_COPY, /never sent to Groq, Qwen or DeepSeek/);
  const migration = readFileSync(new URL("../../supabase/migrations/0024_office_document_storage.sql", import.meta.url), "utf8");
  assert.match(migration, /presentationml\.presentation/);
  assert.match(migration, /spreadsheetml\.sheet/);
  const migrationSql = migration.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
  assert.doesNotMatch(migrationSql, /macroEnabled|pptm|xlsm/);
  for (const page of ["help", "terms", "privacy", "welcome"]) {
    const copy = readFileSync(new URL(`../app/${page}/page.tsx`, import.meta.url), "utf8");
    assert.match(copy, /PPTX|PowerPoint/, `${page} copy must mention PowerPoint`);
    assert.doesNotMatch(copy, /textbook-PDF credits/, `${page} copy must use document credits`);
  }
});
