/**
 * Parsing and lightweight highlighting for fenced code blocks in study
 * text (flashcards, quiz questions/answers, assistant messages).
 *
 * Pure functions only. The renderer maps tokens to React elements, so
 * code content is always escaped by React — there is no HTML string
 * anywhere in this pipeline, and an XSS payload in code stays inert text.
 */

export type TextSegment =
  | { type: "text"; text: string }
  | { type: "code"; language: string; code: string };

/**
 * Split text into plain and fenced-code segments.
 * Handles ```lang fences, fences with no language, and an unclosed
 * final fence (treated as code to the end, which is how a truncated
 * model answer should still render in the IDE panel).
 */
export function parseCodeSegments(input: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const fence = /(?:^|\n)[ \t]{0,3}```([A-Za-z0-9+#._-]{0,24})[^\n]*\r?\n?/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(input)) !== null) {
    const language = (match[1] || "").toLowerCase();
    const codeStart = match.index + match[0].length;
    const closeIndex = input.indexOf("```", codeStart);
    if (match.index > cursor) {
      segments.push({ type: "text", text: input.slice(cursor, match.index + (match[0].startsWith("\n") ? 1 : 0)) });
    }
    if (closeIndex === -1) {
      segments.push({ type: "code", language, code: stripTrailingNewline(input.slice(codeStart)) });
      cursor = input.length;
      break;
    }
    segments.push({ type: "code", language, code: stripTrailingNewline(input.slice(codeStart, closeIndex)) });
    cursor = closeIndex + 3;
    // Skip one newline immediately after the closing fence.
    if (input[cursor] === "\r" && input[cursor + 1] === "\n") cursor += 2;
    else if (input[cursor] === "\n") cursor += 1;
    fence.lastIndex = cursor;
  }
  if (cursor < input.length) segments.push({ type: "text", text: input.slice(cursor) });
  return segments.filter((segment) => segment.type === "code" || segment.text.length > 0);
}

function stripTrailingNewline(value: string): string {
  return value.replace(/\r?\n$/, "");
}

export function hasCodeBlock(input: string): boolean {
  return parseCodeSegments(input).some((segment) => segment.type === "code");
}

const LANGUAGE_LABELS: Record<string, string> = {
  "": "Code",
  c: "C",
  cpp: "C++",
  "c++": "C++",
  csharp: "C#",
  "c#": "C#",
  java: "Java",
  python: "Python",
  py: "Python",
  javascript: "JavaScript",
  js: "JavaScript",
  typescript: "TypeScript",
  ts: "TypeScript",
  sql: "SQL",
  html: "HTML",
  css: "CSS",
  php: "PHP",
  output: "Output",
  text: "Code",
  plaintext: "Code",
  pseudocode: "Pseudocode",
  bash: "Shell",
  sh: "Shell",
  shell: "Shell",
  vb: "VB.NET",
  vbnet: "VB.NET",
  "vb.net": "VB.NET",
};

export function languageLabel(language: string): string {
  const key = language.trim().toLowerCase();
  return LANGUAGE_LABELS[key] ?? (key ? key.charAt(0).toUpperCase() + key.slice(1) : "Code");
}

export type CodeTokenKind = "plain" | "keyword" | "string" | "comment" | "number" | "type";
export type CodeToken = { text: string; kind: CodeTokenKind };

const KEYWORDS = new Set([
  // C / C++ / Java / C# / PHP / JS / TS shared core
  "int", "long", "short", "char", "float", "double", "void", "bool", "boolean", "unsigned", "signed",
  "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue", "return",
  "class", "struct", "enum", "interface", "extends", "implements", "public", "private", "protected",
  "static", "final", "const", "new", "this", "super", "null", "nullptr", "true", "false",
  "try", "catch", "finally", "throw", "throws", "import", "include", "package", "namespace", "using",
  "function", "var", "let", "typeof", "instanceof", "async", "await", "yield",
  // Python
  "def", "elif", "lambda", "pass", "with", "as", "from", "print", "None", "True", "False", "in", "is", "not", "and", "or",
  // SQL
  "SELECT", "FROM", "WHERE", "INSERT", "INTO", "UPDATE", "DELETE", "CREATE", "TABLE", "JOIN", "LEFT",
  "RIGHT", "INNER", "OUTER", "ON", "GROUP", "BY", "ORDER", "HAVING", "LIMIT", "PRIMARY", "KEY",
  "NOT", "NULL", "VALUES", "SET", "AS", "AND", "OR",
  // VB.NET
  "Dim", "Sub", "End", "Module", "Console",
]);

const TYPE_WORDS = new Set([
  "String", "Integer", "Boolean", "System", "Math", "Array", "List", "Map", "Scanner",
  "printf", "scanf", "malloc", "sizeof", "main",
]);

/**
 * Small safe tokenizer: comments, strings, numbers, keywords, and a few
 * type/builtin words get accent colours; everything else stays plain.
 * Tokens always reassemble into the exact original code.
 */
export function highlightCode(code: string, language = ""): CodeToken[] {
  const tokens: CodeToken[] = [];
  const hashComments = /^(python|py|bash|sh|shell|php)$/i.test(language);
  const pattern = new RegExp(
    [
      String.raw`(?<comment>\/\/[^\n]*|\/\*[\s\S]*?\*\/|--[^\n]*${hashComments ? String.raw`|#[^\n]*` : ""})`,
      String.raw`(?<string>"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\`(?:\\.|[^\`\\])*\`)`,
      String.raw`(?<number>\b\d[\d_]*(?:\.\d+)?\b)`,
      String.raw`(?<word>[A-Za-z_$][A-Za-z0-9_$]*)`,
    ].join("|"),
    "g"
  );
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(code)) !== null) {
    if (match.index > cursor) tokens.push({ text: code.slice(cursor, match.index), kind: "plain" });
    const groups = match.groups ?? {};
    if (groups.comment) tokens.push({ text: match[0], kind: "comment" });
    else if (groups.string) tokens.push({ text: match[0], kind: "string" });
    else if (groups.number) tokens.push({ text: match[0], kind: "number" });
    else if (groups.word) {
      const kind: CodeTokenKind = KEYWORDS.has(match[0])
        ? "keyword"
        : TYPE_WORDS.has(match[0]) || /^[A-Z][A-Za-z0-9_]*$/.test(match[0])
          ? "type"
          : "plain";
      tokens.push({ text: match[0], kind });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < code.length) tokens.push({ text: code.slice(cursor), kind: "plain" });
  return tokens;
}

/** Split a plain-text segment on inline `code` spans. */
export function parseInlineCode(text: string): { text: string; code: boolean }[] {
  const parts: { text: string; code: boolean }[] = [];
  const pattern = /`([^`\n]+)`/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > cursor) parts.push({ text: text.slice(cursor, match.index), code: false });
    parts.push({ text: match[1], code: true });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), code: false });
  return parts;
}
