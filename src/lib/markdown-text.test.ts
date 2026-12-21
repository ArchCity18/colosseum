import assert from "node:assert/strict";
import test from "node:test";
import { parseInlineFormatting, parseMarkdownBlocks } from "./markdown-text";

// Regression sample shaped like the live "explain triggers in DBMS"
// council answer that rendered as raw markdown on 2026-12-21.
const TRIGGERS = [
  "### What Is a Trigger?",
  "",
  "A **trigger** is a special kind of stored program. It *listens* for events on `employees`.",
  "",
  "| Timing | Meaning |",
  "|--------|---------|",
  "| **BEFORE** | Runs before the write |",
  "| **AFTER** | Runs after the write |",
  "",
  "---",
  "",
  "## Watch out",
  "",
  "- Recursive triggers can loop",
  "- Keep them short",
  "",
  "1. Identify a rule",
  "2. Sketch the tables",
].join("\n");

test("parses headings, tables, lists and rules from a tutor answer", () => {
  const blocks = parseMarkdownBlocks(TRIGGERS);
  assert.deepEqual(blocks[0], { type: "heading", level: 3, text: "What Is a Trigger?" });
  const table = blocks.find((b) => b.type === "table");
  assert.ok(table && table.type === "table");
  assert.deepEqual(table.header, ["Timing", "Meaning"]);
  assert.deepEqual(table.rows, [
    ["**BEFORE**", "Runs before the write"],
    ["**AFTER**", "Runs after the write"],
  ]);
  assert.ok(blocks.some((b) => b.type === "rule"));
  const lists = blocks.filter((b) => b.type === "list");
  assert.equal(lists.length, 2);
  assert.deepEqual(lists[0], { type: "list", ordered: false, items: ["Recursive triggers can loop", "Keep them short"] });
  assert.deepEqual(lists[1], { type: "list", ordered: true, items: ["Identify a rule", "Sketch the tables"] });
});

test("inline formatting: code literal, bold, italic, identifiers intact", () => {
  const parts = parseInlineFormatting("A **trigger** *listens* on `salary_log` and old_salary stays.");
  assert.deepEqual(parts, [
    { text: "A " },
    { text: "trigger", bold: true },
    { text: " " },
    { text: "listens", italic: true },
    { text: " on " },
    { text: "salary_log", code: true },
    { text: " and old_salary stays." },
  ]);
});

test("XSS payloads stay inert text in blocks and inline parts", () => {
  const payload = '## <script>alert(1)</script>\n\n<img src=x onerror="alert(2)"> and **<b>bold</b>**';
  const blocks = parseMarkdownBlocks(payload);
  // Payload survives only as literal text for React to escape.
  assert.equal(blocks[0].type, "heading");
  if (blocks[0].type === "heading") assert.equal(blocks[0].text, "<script>alert(1)</script>");
  const inline = parseInlineFormatting("**<b>bold</b>**");
  assert.deepEqual(inline, [{ text: "<b>bold</b>", bold: true }]);
});

test("ragged table rows are normalised, plain text stays a paragraph", () => {
  const blocks = parseMarkdownBlocks("| A | B |\n|---|---|\n| only |\n| x | y | z |");
  assert.deepEqual(blocks, [
    { type: "table", header: ["A", "B"], rows: [["only", ""], ["x", "y"]] },
  ]);
  assert.deepEqual(parseMarkdownBlocks("Just a sentence.\nStill same paragraph."), [
    { type: "paragraph", text: "Just a sentence.\nStill same paragraph." },
  ]);
  assert.deepEqual(parseMarkdownBlocks(""), []);
});
