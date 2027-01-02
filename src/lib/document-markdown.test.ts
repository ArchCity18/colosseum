import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import test from "node:test";
import {
  confidenceBand,
  confidenceWarning,
  documentMarkdownFor,
  editedDocumentMarkdown,
  estimateImageTokens,
  estimatePdfTokens,
  estimateTextTokens,
  linesToMarkdown,
  markdownQuality,
  parseVisionExtraction,
  photoRouteDecision,
  scaledDimensions,
  structuredBlock,
  tokenComparison,
  upsertDocumentMarkdown,
  VISION_EXTRACTION_INSTRUCTION,
  type DocumentMarkdown,
} from "./document-markdown";
import { extractPdfMarkdown } from "./pdf-markdown-server";
import { parseWorkspaceData } from "./local-workspace";
import { assignDocumentCourse } from "./course-library";
import { mergeSection } from "./workspace-sync";

/** Minimal digital PDF with a real text layer (one content stream). */
function makePdf(contentStream: string, { compress = false, pages = 1 } = {}): Uint8Array {
  const streamBytes = compress ? deflateSync(Buffer.from(contentStream, "latin1")) : Buffer.from(contentStream, "latin1");
  const pageObjects = Array.from({ length: pages }, (_, i) =>
    `${4 + i} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 3 0 R >>\nendobj`).join("\n");
  const pdf = [
    "%PDF-1.4",
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj",
    `2 0 obj\n<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${4 + i} 0 R`).join(" ")}] /Count ${pages} >>\nendobj`,
    `3 0 obj\n<< /Length ${streamBytes.length}${compress ? " /Filter /FlateDecode" : ""} >>\nstream`,
  ].join("\n") + "\n";
  return Buffer.concat([
    Buffer.from(pdf, "latin1"),
    streamBytes,
    Buffer.from(`\nendstream\nendobj\n${pageObjects}\ntrailer\n<< /Root 1 0 R >>\n%%EOF`, "latin1"),
  ]);
}

const LECTURE_STREAM = [
  "BT /F1 22 Tf 72 720 Td (Introduction to Databases) Tj ET",
  "BT /F1 11 Tf 72 690 Td (A database stores related data so it can be queried reliably.) Tj ET",
  "BT /F1 11 Tf 72 672 Td (Key ideas include tables, keys and normal forms for design.) Tj ET",
  "BT /F2 15 Tf 72 640 Td (1.1 Relational Model) Tj ET",
  "BT /F1 11 Tf 72 618 Td (- Tables hold rows and columns) Tj ET",
  "BT /F1 11 Tf 72 600 Td (- Primary keys identify each row uniquely) Tj ET",
  "BT /F1 11 Tf 72 582 Td (- Foreign keys link tables together safely) Tj ET",
  "BT /F1 11 Tf 72 550 Td (Normal forms reduce redundancy and update anomalies in schemas.) Tj ET",
  "BT /F1 11 Tf 72 532 Td (Students practise with worked examples and past paper questions.) Tj ET",
].join("\n");

test("digital PDF extracts to markdown with headings and lists (plain + flate)", () => {
  for (const compress of [false, true]) {
    const result = extractPdfMarkdown(makePdf(LECTURE_STREAM, { compress }));
    assert.match(result.markdown, /^# Introduction to Databases/m);
    assert.match(result.markdown, /^## 1\.1 Relational Model/m);
    assert.match(result.markdown, /^- Tables hold rows and columns/m);
    assert.equal(result.pages, 1);
    assert.ok(result.confidence >= 0.55, `confidence ${result.confidence}`);
    assert.equal(result.documentMarkdown.source, "digital-pdf");
    assert.equal(result.documentMarkdown.sourceTokenEstimate, 258);
  }
});

test("scanned-style PDF with no text layer is low confidence and quality-gated out", () => {
  const result = extractPdfMarkdown(makePdf("q 612 0 0 792 0 0 cm /Im1 Do Q"));
  assert.equal(result.markdown.trim(), "");
  assert.equal(result.confidence, 0);
  assert.equal(result.quality.ok, false);
  assert.match(result.quality.reasons.join(" "), /only 0 characters/);
});

test("linesToMarkdown shapes tables, code and equations", () => {
  const markdown = linesToMarkdown([
    { text: "Results Summary", fontSize: 18 },
    { text: "Body text that is long enough to be a normal paragraph here.", fontSize: 11 },
    { text: "Name    Score    Grade", fontSize: 11 },
    { text: "Ama     92       A", fontSize: 11 },
    { text: "Kwame   85       B", fontSize: 11 },
    { text: "def add(a, b):", fontSize: 11, monospace: true },
    { text: "    return a + b", fontSize: 11, monospace: true },
    { text: "E = mc^2", fontSize: 11 },
    { text: "1. First step", fontSize: 11 },
  ]);
  assert.match(markdown, /^# Results Summary/m);
  assert.match(markdown, /\| Name \| Score \| Grade \|/);
  assert.match(markdown, /\| --- \| --- \| --- \|/);
  assert.match(markdown, /```\ndef add\(a, b\):/);
  assert.match(markdown, /\$\$E = mc\^2\$\$/);
  assert.match(markdown, /^1\. First step/m);
});

test("token estimates: markdown reuse beats re-sending the source", () => {
  assert.equal(estimatePdfTokens(10), 2580);
  assert.equal(estimateImageTokens(1600, 1200), 3 * 2 * 258);
  assert.ok(estimateTextTokens("hello world this is a test") > 0);
  const markdown = "# Notes\n\n" + "Photosynthesis converts light energy into chemical energy in plants. ".repeat(6);
  const comparison = tokenComparison(markdown, estimatePdfTokens(4));
  assert.ok(comparison.markdownTokens < comparison.sourceTokens);
  assert.ok(comparison.savedPerAsk > 0);
  assert.match(comparison.summary, /less per question/);
});

const VISION_FIXTURES: Record<string, { structured: string; expect: RegExp }> = {
  circuit: { structured: "V1 n1 0 5V\nR1 n1 n2 10k\nR2 n2 0 20k", expect: /```netlist\nV1 n1 0 5V/ },
  graph: { structured: "x,y\n0,0\n1,2\n2,4", expect: /```data\nx,y/ },
  flowchart: { structured: "flowchart TD\n  A[Start] --> B{Valid?}\n  B -->|yes| C[Save]", expect: /```mermaid\nflowchart TD/ },
  table: { structured: "| Term | Meaning |\n| --- | --- |\n| Key | Identifier |", expect: /\| Term \| Meaning \|/ },
  geometry: { structured: "A(0,0) B(3,0) C(0,4); |AB|=3, |AC|=4, |BC|=5; $\\angle A = 90^\\circ$", expect: /```geometry\nA\(0,0\)/ },
  equation: { structured: "\\int_0^1 x^2 \\, dx = \\frac{1}{3}", expect: /\$\$\\int_0\^1/ },
  handwriting: { structured: "", expect: /# Revision notes/ },
};

for (const [kind, fixture] of Object.entries(VISION_FIXTURES)) {
  test(`2D/photo extraction: ${kind} keeps native structure in markdown`, () => {
    const parsed = parseVisionExtraction({
      kind,
      confidence: 0.88,
      markdown: kind === "handwriting" ? "# Revision notes\n\n- Revise normal forms" : `Photo of a ${kind}.`,
      structured: fixture.structured,
      warnings: [],
    });
    assert.ok(parsed);
    assert.equal(parsed.kind, kind);
    assert.match(parsed.markdown, fixture.expect);
  });
}

test("vision extraction validation: clamps confidence, rejects empty, defaults kind", () => {
  assert.equal(parseVisionExtraction({ markdown: "  " }), null);
  assert.equal(parseVisionExtraction(null), null);
  const parsed = parseVisionExtraction({ kind: "banana", confidence: 7, markdown: "Text", structured: "", warnings: ["blurry corner"] });
  assert.equal(parsed?.kind, "mixed");
  assert.equal(parsed?.confidence, 1);
  assert.deepEqual(parsed?.warnings, ["blurry corner"]);
  assert.match(VISION_EXTRACTION_INSTRUCTION, /netlist/);
  assert.match(VISION_EXTRACTION_INSTRUCTION, /Mermaid/);
  assert.match(VISION_EXTRACTION_INSTRUCTION, /\[illegible\]/);
});

test("confidence gating bands and warnings", () => {
  assert.equal(confidenceBand(0.9), "high");
  assert.equal(confidenceBand(0.7), "medium");
  assert.equal(confidenceBand(0.5), "low");
  assert.equal(confidenceBand(0.2), "unusable");
  assert.equal(confidenceWarning(0.95), null);
  assert.match(confidenceWarning(0.5) ?? "", /re-send a clearer/);
  assert.match(confidenceWarning(0.2) ?? "", /could not read/);
});

test("generation quality gate: short, garbled or low-confidence markdown falls back", () => {
  const good = "# Chapter\n\n" + "Databases store related data in tables with keys and constraints. ".repeat(10);
  assert.equal(markdownQuality(good, 0.9).ok, true);
  assert.equal(markdownQuality("short", 0.95).ok, false);
  assert.equal(markdownQuality(good, 0.4).ok, false);
  const garbled = "�".repeat(600) + " x".repeat(100);
  assert.equal(markdownQuality(garbled, 0.95).ok, false);
});

test("privacy routing: photo Gemini-only, council markdown needs consent", () => {
  const single = photoRouteDecision({ council: false, councilMarkdownConsent: false });
  assert.deepEqual(single, { ok: true, visionProvider: "gemini", councilProviders: ["gemini"] });
  const noConsent = photoRouteDecision({ council: true, councilMarkdownConsent: false });
  assert.equal(noConsent.ok, false);
  const consented = photoRouteDecision({ council: true, councilMarkdownConsent: true });
  assert.deepEqual(consented, { ok: true, visionProvider: "gemini", councilProviders: ["gemini", "gpt-oss", "qwen"] });

  // Route-level pins: the photo route never imports Groq directly for
  // the image, and generation routes keep markdown Gemini-only.
  const photoRoute = readFileSync("src/app/api/assistant/photo/route.ts", "utf8");
  assert.doesNotMatch(photoRoute, /askGroq/);
  assert.match(photoRoute, /photoRouteDecision/);
  assert.match(photoRoute, /inlineData/);
  for (const route of ["src/app/api/study-set/route.ts", "src/app/api/textbook/route.ts", "src/app/api/document-markdown/route.ts"]) {
    const source = readFileSync(route, "utf8");
    assert.doesNotMatch(source, /askGroq|GROQ_API_KEY/, `${route} must stay Gemini/local only`);
    assert.match(source, /requestBearerNeedsMfa/, `${route} keeps the MFA gate`);
    assert.match(source, /isAllowedApiOrigin/, `${route} keeps bearer+cookie origin handling`);
  }
});

test("photo compression plan scales longest side, keeps small images", () => {
  assert.deepEqual(scaledDimensions(4032, 3024), { width: 1600, height: 1200, scaled: true });
  assert.deepEqual(scaledDimensions(800, 600), { width: 800, height: 600, scaled: false });
  assert.deepEqual(scaledDimensions(0, 0), { width: 0, height: 0, scaled: false });
});

const sampleMarkdown: DocumentMarkdown = {
  markdown: "# Databases\n\nTables, keys and normal forms explained for revision and practice questions.",
  source: "digital-pdf",
  kind: "text",
  confidence: 0.9,
  tokenEstimate: 25,
  sourceTokenEstimate: 258,
  pages: 1,
  updatedAt: "2026-12-27T00:00:00.000Z",
};

test("canonical markdown syncs in documentMeta and survives course moves + edits", () => {
  const meta = upsertDocumentMarkdown([{ path: "u1/a.pdf", course: "DBMS" }], "u1/a.pdf", sampleMarkdown);
  assert.equal(documentMarkdownFor(meta, "u1/a.pdf")?.markdown, sampleMarkdown.markdown);
  const moved = assignDocumentCourse(meta, "u1/a.pdf", "");
  assert.equal(documentMarkdownFor(moved, "u1/a.pdf")?.markdown, sampleMarkdown.markdown, "clearing course keeps markdown");
  const edited = editedDocumentMarkdown(sampleMarkdown, "# Corrected\n\nStudent fix.", "2026-12-27T01:00:00.000Z");
  assert.equal(edited.source, "edited");
  assert.equal(edited.confidence, 0.9);

  // Workspace parse (offline/local copy) keeps markdown + photo attachment.
  const workspace = parseWorkspaceData({
    documentMeta: meta,
    chats: [{
      id: "c1", title: "Photo", createdAt: "2026-12-27T00:00:00.000Z", updatedAt: "2026-12-27T00:00:00.000Z",
      messages: [
        { role: "user", content: "Explain", attachment: { thumbnail: "data:image/jpeg;base64,abc", markdown: "```netlist\nR1 n1 n2 10k\n```", kind: "circuit", confidence: 0.88, tokenEstimate: 12, sourceTokenEstimate: 1548 } },
        { role: "model", content: "Answer" },
      ],
    }],
  });
  assert.equal(workspace.documentMeta?.[0].markdown?.source, "digital-pdf");
  assert.equal(workspace.chats[0].messages[0].attachment?.kind, "circuit");

  // Sync merge: markdown item unions by path, newer edit wins.
  const older = { schemaVersion: 2, items: meta, meta: { "u1/a.pdf": "2026-12-27T00:00:00.000Z" }, tombstones: {} };
  const newerMeta = upsertDocumentMarkdown(meta, "u1/a.pdf", edited);
  const newer = { schemaVersion: 2, items: newerMeta, meta: { "u1/a.pdf": "2026-12-27T02:00:00.000Z" }, tombstones: {} };
  const merged = mergeSection("documentMeta", older, newer);
  assert.equal(merged.schemaVersion, 7); // v7: consentEpoch + explicit-null clears (v6 topic/source/pacing, v5 guideState, v4 agent sections)
  const item = (merged.items as { markdown?: DocumentMarkdown }[])[0];
  assert.equal(item.markdown?.source, "edited");
});

test("structuredBlock labels native structures", () => {
  assert.match(structuredBlock("circuit", "R1 a b 1k"), /^```netlist/);
  assert.match(structuredBlock("flowchart", "A --> B"), /^```mermaid/);
  assert.equal(structuredBlock("table", "| a |"), "| a |");
  assert.equal(structuredBlock("equation", "x=1"), "$$x=1$$");
  assert.equal(structuredBlock("text", ""), "");
});

test("help and privacy copy state the photo/markdown boundary", () => {
  const help = readFileSync("src/app/help/page.tsx", "utf8");
  const privacy = readFileSync("src/app/privacy/page.tsx", "utf8");
  assert.match(help, /never sent to Groq or Qwen/);
  assert.match(help, /tick the consent box/);
  assert.match(help, /1 assistant credit, or 3 with AI/);
  assert.match(privacy, /photo itself is never sent to Groq or Qwen/);
  assert.match(privacy, /Your documents and their markdown are never sent to Groq, Qwen or DeepSeek/);
});
