"use client";

import { useState } from "react";
import { Check, Copy, Download, Printer } from "lucide-react";
import type { LocalTextbook } from "@/lib/local-workspace";
import { chapterToMarkdown, chapterWordCount, type TextbookChapter } from "@/lib/textbook";
import { RichText } from "@/components/rich-text";

function slug(text: string) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "chapter";
}

/**
 * Long-form textbook reader: table of contents with anchors, objectives,
 * sections (IDE panels for code via RichText), glossary, summary, review
 * questions. Print stylesheet in sections.css; markdown download/copy.
 */
export function TextbookReader({ chapter, course, sourcePages }: { chapter: TextbookChapter; course?: string; sourcePages?: number }) {
  const [copied, setCopied] = useState(false);
  const words = chapterWordCount(chapter);

  function downloadMarkdown() {
    const blob = new Blob([chapterToMarkdown(chapter, course)], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${slug(chapter.title)}.md`;
    link.click();
    URL.revokeObjectURL(url);
  }

  async function copyMarkdown() {
    try {
      await navigator.clipboard.writeText(chapterToMarkdown(chapter, course));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <article className="textbook-reader">
      <header className="textbook-header">
        <span className="panel-kicker">TEXTBOOK CHAPTER</span>
        <h2>{chapter.title}</h2>
        <p className="textbook-meta">
          {course ? `${course} · ` : ""}{chapter.sections.length} sections · about {words.toLocaleString()} words
          {sourcePages ? ` · from a ${sourcePages}-page PDF` : ""} · Generated from your PDF — check against the source.
        </p>
        <div className="textbook-actions">
          <button type="button" className="button button-secondary" onClick={() => window.print()}><Printer size={14} /> Print / save PDF</button>
          <button type="button" className="button button-secondary" onClick={downloadMarkdown}><Download size={14} /> Download .md</button>
          <button type="button" className="button button-secondary" onClick={() => void copyMarkdown()}>{copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy markdown"}</button>
        </div>
      </header>

      <nav className="textbook-toc" aria-label="Chapter contents">
        <strong>Contents</strong>
        <ol>
          <li><a href="#textbook-objectives">Learning objectives</a></li>
          <li><a href="#textbook-introduction">Introduction</a></li>
          {chapter.sections.map((section, index) => (
            <li key={index}><a href={`#textbook-section-${index + 1}`}>{index + 1}. {section.heading}</a></li>
          ))}
          <li><a href="#textbook-key-terms">Key terms</a></li>
          <li><a href="#textbook-summary">Chapter summary</a></li>
          <li><a href="#textbook-review">Review questions</a></li>
        </ol>
      </nav>

      <section id="textbook-objectives" className="textbook-block">
        <h3>Learning objectives</h3>
        <p>After studying this chapter, you should be able to:</p>
        <ul>{chapter.objectives.map((objective, index) => <li key={index}>{objective}</li>)}</ul>
      </section>

      <section id="textbook-introduction" className="textbook-block">
        <h3>Introduction</h3>
        <RichText text={chapter.introduction} className="textbook-prose" />
      </section>

      {chapter.sections.map((section, index) => (
        <section key={index} id={`textbook-section-${index + 1}`} className="textbook-block">
          <h3>{index + 1}. {section.heading}</h3>
          <RichText text={section.body} className="textbook-prose" />
          {section.workedExample && (
            <div className="textbook-example">
              <strong>Worked example</strong>
              <RichText text={section.workedExample} className="textbook-prose" />
            </div>
          )}
        </section>
      ))}

      <section id="textbook-key-terms" className="textbook-block">
        <h3>Key terms</h3>
        <dl className="textbook-glossary">
          {chapter.keyTerms.map((item, index) => (
            <div key={index}><dt>{item.term}</dt><dd>{item.definition}</dd></div>
          ))}
        </dl>
      </section>

      <section id="textbook-summary" className="textbook-block">
        <h3>Chapter summary</h3>
        <RichText text={chapter.summary} className="textbook-prose" />
      </section>

      <section id="textbook-review" className="textbook-block">
        <h3>Review questions</h3>
        <ol>{chapter.reviewQuestions.map((question, index) => <li key={index}>{question}</li>)}</ol>
      </section>
    </article>
  );
}

export function SavedTextbookReader({ textbook }: { textbook: LocalTextbook }) {
  return <TextbookReader chapter={textbook.chapter} course={textbook.course} sourcePages={textbook.sourcePages} />;
}
