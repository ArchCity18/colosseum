"use client";

import { memo, useMemo, useState } from "react";
import { Check, Copy } from "lucide-react";
import { highlightCode, languageLabel, parseCodeSegments } from "@/lib/code-text";
import { parseInlineFormatting, parseMarkdownBlocks } from "@/lib/markdown-text";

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

const InlineText = memo(function InlineText({ text }: { text: string }) {
  const parts = useMemo(() => parseInlineFormatting(text), [text]);
  return (
    <>
      {parts.map((part, index) => {
        if (part.code) return <code className="inline-code" key={index}>{part.text}</code>;
        let node: React.ReactNode = part.text;
        if (part.italic) node = <em>{node}</em>;
        if (part.bold) node = <strong>{node}</strong>;
        if (part.strike) node = <s>{node}</s>;
        if (part.href) {
          return (
            <a className="md-link" key={index} href={part.href} target="_blank" rel="noopener noreferrer">
              {node}
            </a>
          );
        }
        return <span key={index}>{node}</span>;
      })}
    </>
  );
});

/**
 * Safe markdown blocks (headings, tables, lists, rules, paragraphs).
 * Span/table elements only, all content as React text — model output
 * can never inject markup. Tables scroll horizontally on small screens.
 */
function MarkdownBlocks({ text }: { text: string }) {
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);
  return (
    <>
      {blocks.map((block, index) => {
        if (block.type === "heading") {
          return (
            <span key={index} className={`md-heading md-heading-${Math.min(block.level, 4)}`} role="heading" aria-level={Math.min(block.level + 2, 6)}>
              <InlineText text={block.text} />
            </span>
          );
        }
        if (block.type === "rule") return <span key={index} className="md-rule" aria-hidden="true" />;
        if (block.type === "quote") {
          return (
            <blockquote key={index} className="md-quote">
              <InlineText text={block.text} />
            </blockquote>
          );
        }
        if (block.type === "list") {
          const ListTag = block.ordered ? "ol" : "ul";
          return (
            <ListTag key={index} className="md-list" {...(block.ordered && block.start ? { start: block.start } : {})}>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}><InlineText text={item} /></li>
              ))}
            </ListTag>
          );
        }
        if (block.type === "table") {
          return (
            <span key={index} className="md-table-wrap">
              <table className="md-table">
                <thead>
                  <tr>
                    {block.header.map((cell, cellIndex) => (
                      <th key={cellIndex} scope="col"><InlineText text={cell} /></th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr key={rowIndex}>
                      {row.map((cell, cellIndex) => (
                        <td key={cellIndex}><InlineText text={cell} /></td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </span>
          );
        }
        return (
          <span key={index} className="md-paragraph">
            <InlineText text={block.text} />
          </span>
        );
      })}
    </>
  );
}

/**
 * Renders study text with fenced code blocks as IDE panels, safe
 * markdown (headings/tables/lists/bold/italic) and inline `code` chips.
 */
// Memoised: flipping a card or tapping a confidence option re-renders
// the study session, and unchanged card text should not re-tokenize
// markdown/code or rebuild its DOM subtree.
export const RichText = memo(function RichText({ text, className }: { text: string; className?: string }) {
  const segments = useMemo(() => parseCodeSegments(text ?? ""), [text]);
  return (
    <span className={`rich-text${className ? ` ${className}` : ""}`}>
      {segments.map((segment, index) =>
        segment.type === "code" ? (
          <CodePanel key={index} language={segment.language} code={segment.code} />
        ) : (
          <MarkdownBlocks key={index} text={segment.text} />
        )
      )}
    </span>
  );
});
