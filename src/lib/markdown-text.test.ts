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
  assert.deepEqual(lists[1], { type: "list", ordered: true, items: ["Identify a rule", "Sketch the tables"], start: 1 });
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

import { markdownToPlainText, normaliseHeadingText } from "./markdown-text";

test("AI-ish decorations normalise: emoji numbers, stray markers, stacked rules", () => {
  const answer = [
    "---",
    "## 1️⃣ Why Do We Use Triggers?",
    "",
    "A **trigger** fires **automatically**.",
    "",
    "---",
    "---",
    "",
    "## 🚀 Watch Out",
    "",
    "Unmatched **bold and a * b stays multiplication, *ptr stays a pointer.",
    "",
    "---",
  ].join("\n");
  const blocks = parseMarkdownBlocks(answer);
  assert.deepEqual(blocks[0], { type: "heading", level: 2, text: "1. Why Do We Use Triggers?" });
  assert.equal(blocks.filter((b) => b.type === "rule").length, 1);
  assert.ok(blocks.some((b) => b.type === "heading" && b.text === "Watch Out"));
  const plain = markdownToPlainText(answer);
  assert.ok(!plain.includes("**"), plain);
  assert.ok(!plain.includes("---"), plain);
  assert.ok(!plain.includes("1️⃣"), plain);
  assert.ok(plain.includes("a * b"), plain);
  assert.ok(plain.includes("*ptr"), plain);
  assert.equal(normaliseHeadingText("**Key Terms**"), "Key Terms");
});

test("links, quotes, setext, lone-bold headings, safe hrefs only", () => {
  const blocks = parseMarkdownBlocks(
    [
      "Big Title",
      "=========",
      "",
      "> Remember: test the condition inside the body.",
      "",
      "**Quick check**",
      "",
      "Read [the docs](https://example.com/docs) or [bad](javascript:alert(1)).",
    ].join("\n")
  );
  assert.deepEqual(blocks[0], { type: "heading", level: 1, text: "Big Title" });
  assert.equal(blocks[1].type, "quote");
  assert.deepEqual(blocks[2], { type: "heading", level: 3, text: "Quick check" });
  const inline = parseInlineFormatting("Read [the docs](https://example.com/docs) or [bad](javascript:alert(1)) and ![diagram](x.png).");
  assert.ok(inline.some((p) => p.href === "https://example.com/docs" && p.text === "the docs"));
  assert.ok(!inline.some((p) => p.href?.startsWith("javascript:")));
  assert.ok(inline.some((p) => p.text === "diagram"));
});

test("full triggers answer renders with zero raw markdown in plain text", () => {
  const answer = [
    "### What Is a Trigger?",
    "",
    "A **trigger** is a stored program. It *listens* for events.",
    "",
    "| Alarm | Event | Action |",
    "|---|---|---|",
    "| Smoke alarm | Smoke | Sounds |",
    "| **Database trigger** | INSERT/UPDATE/DELETE | Runs SQL |",
    "",
    "---",
    "",
    "## 1️⃣ Why Do We Use Triggers?",
    "",
    "- **Enforce rules** — reject bad rows",
    "- Keep an `audit_log`",
    "",
    "```sql",
    "CREATE TRIGGER trg AFTER UPDATE ON employees FOR EACH ROW BEGIN END;",
    "```",
  ].join("\n");
  const plain = markdownToPlainText(answer);
  for (const raw of ["**", "###", "|---", "1️⃣"]) assert.ok(!plain.includes(raw), `${raw} in: ${plain}`);
  assert.ok(plain.includes("1. Why Do We Use Triggers?"));
  assert.ok(plain.includes("audit_log"));
});
