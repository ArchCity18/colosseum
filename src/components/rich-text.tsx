"use client";

import { useMemo, useState } from "react";
import { Check, Copy } from "lucide-react";
import { highlightCode, languageLabel, parseCodeSegments, parseInlineCode } from "@/lib/code-text";

/**
 * IDE-style code panel: dark editor surface, language header, copy
 * button, line numbers, horizontal scroll (indentation never wraps).
 * Code is rendered from tokenizer output as React text nodes, so any
 * markup inside the code stays inert.
 */
export function CodePanel({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const lines = useMemo(() => code.split("\n"), [code]);
  const tokensByLine = useMemo(
    () => lines.map((line) => highlightCode(line, language)),
    [lines, language]
  );

  async function copyCode(event: React.MouseEvent) {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }

  return (
    <span className="ide-panel" role="group" aria-label={`${languageLabel(language)} code`}>
      <span className="ide-panel-head">
        <span className="ide-panel-dots" aria-hidden="true"><i /><i /><i /></span>
        <span className="ide-panel-language">{languageLabel(language)}</span>
        <button
          type="button"
          className="ide-panel-copy"
          onClick={copyCode}
          aria-label={`Copy ${languageLabel(language)} code`}
        >
          {copied ? <Check size={13} /> : <Copy size={13} />}
          {copied ? "Copied" : "Copy"}
        </button>
      </span>
      <span className="ide-panel-body">
        <span className="ide-panel-lines" aria-hidden="true">
          {lines.map((_, index) => (
            <span key={index}>{index + 1}</span>
          ))}
        </span>
        <code className="ide-panel-code">
          {tokensByLine.map((tokens, lineIndex) => (
            <span className="ide-panel-line" key={lineIndex}>
              {tokens.length === 0
                ? " "
                : tokens.map((token, tokenIndex) => (
                    <span key={tokenIndex} className={`ide-token-${token.kind}`}>{token.text}</span>
                  ))}
              {lineIndex < lines.length - 1 ? "\n" : ""}
            </span>
          ))}
        </code>
      </span>
    </span>
  );
}

function InlineText({ text }: { text: string }) {
  return (
    <>
      {parseInlineCode(text).map((part, index) =>
        part.code ? (
          <code className="inline-code" key={index}>{part.text}</code>
        ) : (
          <span key={index}>{part.text}</span>
        )
      )}
    </>
  );
}

/**
 * Renders study text with fenced code blocks as IDE panels and inline
 * `code` as mono chips. Plain text keeps its line breaks. Safe to use
 * inside paragraphs, buttons' faces, and list items (span-based).
 */
export function RichText({ text, className }: { text: string; className?: string }) {
  const segments = useMemo(() => parseCodeSegments(text ?? ""), [text]);
  return (
    <span className={`rich-text${className ? ` ${className}` : ""}`}>
      {segments.map((segment, index) =>
        segment.type === "code" ? (
          <CodePanel key={index} language={segment.language} code={segment.code} />
        ) : (
          <InlineText key={index} text={segment.text} />
        )
      )}
    </span>
  );
}
