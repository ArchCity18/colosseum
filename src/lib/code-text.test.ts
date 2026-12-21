import assert from "node:assert/strict";
import test from "node:test";
import {
  hasCodeBlock,
  highlightCode,
  languageLabel,
  parseCodeSegments,
  parseInlineCode,
} from "./code-text";

test("parses a fenced block with language and surrounding text", () => {
  const segments = parseCodeSegments("Try this:\n```c\nint main(void) {\n  return 0;\n}\n```\nIt returns zero.");
  assert.deepEqual(segments, [
    { type: "text", text: "Try this:\n" },
    { type: "code", language: "c", code: "int main(void) {\n  return 0;\n}" },
    { type: "text", text: "It returns zero." },
  ]);
});

test("parses multiple blocks, no-language fences, and output blocks", () => {
  const segments = parseCodeSegments("```python\nprint(1)\n```\nthen\n```\nplain\n```\n```output\n1\n```");
  assert.equal(segments.filter((s) => s.type === "code").length, 3);
  assert.equal(hasCodeBlock("no code here"), false);
  assert.equal(hasCodeBlock("```\nx\n```"), true);
});

test("unclosed fence renders as code to the end", () => {
  const segments = parseCodeSegments("Answer:\n```java\nclass Main {");
  assert.deepEqual(segments[1], { type: "code", language: "java", code: "class Main {" });
});

test("inline code spans are split out", () => {
  assert.deepEqual(parseInlineCode("Use `printf` with `%d` here."), [
    { text: "Use ", code: false },
    { text: "printf", code: true },
    { text: " with ", code: false },
    { text: "%d", code: true },
    { text: " here.", code: false },
  ]);
});

test("language labels are human readable", () => {
  assert.equal(languageLabel("cpp"), "C++");
  assert.equal(languageLabel("py"), "Python");
  assert.equal(languageLabel("output"), "Output");
  assert.equal(languageLabel(""), "Code");
  assert.equal(languageLabel("rust"), "Rust");
});

test("highlighter tokens reassemble into the exact code, XSS payload stays text", () => {
  const code = 'String x = "<script>alert(1)</script>"; // <img src=x onerror=alert(2)>\nint n = 42;';
  const tokens = highlightCode(code, "java");
  assert.equal(tokens.map((token) => token.text).join(""), code);
  // The payload is inside a string/comment token — rendered as React
  // text, never as HTML. No token kind ever carries markup semantics.
  assert.ok(tokens.some((token) => token.kind === "string" && token.text.includes("<script>")));
  assert.ok(tokens.some((token) => token.kind === "comment"));
  assert.ok(tokens.some((token) => token.kind === "keyword" && token.text === "int"));
  assert.ok(tokens.some((token) => token.kind === "number" && token.text === "42"));
});

test("highlighter covers python hash comments and SQL keywords", () => {
  const python = highlightCode("# add them\ndef add(a, b):\n    return a + b", "python");
  assert.ok(python.some((t) => t.kind === "comment"));
  assert.ok(python.some((t) => t.kind === "keyword" && t.text === "def"));
  const sql = highlightCode("SELECT name FROM students WHERE id = 7;", "sql");
  assert.ok(sql.some((t) => t.kind === "keyword" && t.text === "SELECT"));
  assert.equal(sql.map((t) => t.text).join(""), "SELECT name FROM students WHERE id = 7;");
});
