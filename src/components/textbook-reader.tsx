"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { Brain, Check, Copy, Download, Eye, Layers3, ListChecks, Printer } from "lucide-react";
import { textbookCheckpoints } from "@/lib/learning";
import type { LocalTextbook } from "@/lib/local-workspace";
import { chapterToMarkdown, chapterWordCount, type TextbookChapter } from "@/lib/textbook";
import { RichText } from "@/components/rich-text";
import { countLabel } from "@/lib/plural";

function slug(text: string) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "chapter";
}

/**
 * Long-form textbook reader: table of contents with anchors, objectives,
 * sections (IDE panels for code via RichText), glossary, summary, review
 * questions. Print stylesheet in sections.css; markdown download/copy.
 */
export function TextbookReader({ chapter, course, sourcePages }: { chapter: TextbookChapter; course?: string; sourcePages?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [revealed, setRevealed] = useState<Record<number, boolean>>({});
  const checkpoints = textbookCheckpoints(chapter);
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
      setCopyState("copied");
      setTimeout(() => setCopyState("idle"), 2500);
    } catch {
      // Never fail silently: name the fallback that always works.
      setCopyState("failed");
    }
  }

  return (
    <article className="textbook-reader">
      <header className="textbook-header">
        <span className="panel-kicker">TEXTBOOK CHAPTER</span>
        <h2>{chapter.title}</h2>
        <p className="textbook-meta">
          {course ? `${course} · ` : ""}{countLabel(chapter.sections.length, "section")} · about {words.toLocaleString()} {words === 1 ? "word" : "words"}
          {sourcePages ? ` · from a ${sourcePages}-page/slide/sheet document` : ""} · Generated from your document — check against the source.
        </p>
        <div className="textbook-actions">
          <button type="button" className="button button-secondary" onClick={() => window.print()}><Printer size={14} /> Print / save PDF</button>
          <button type="button" className="button button-secondary" onClick={downloadMarkdown}><Download size={14} /> Download .md</button>
          <button type="button" className="button button-secondary" onClick={() => void copyMarkdown()}>{copyState === "copied" ? <Check size={14} /> : <Copy size={14} />} {copyState === "copied" ? "Copied" : "Copy markdown"}</button>
          <span className="textbook-copy-status" role="status" aria-live="polite">{copyState === "copied" ? "Chapter markdown copied." : copyState === "failed" ? "Copy was blocked by this browser — use Download .md instead." : ""}</span>
        </div>
      </header>

      <nav className="textbook-toc" aria-label="Chapter contents">
        <strong>Contents</strong>
        <ol>
          <li><a href={`#${uid}-textbook-objectives`}>Learning objectives</a></li>
          <li><a href={`#${uid}-textbook-introduction`}>Introduction</a></li>
          {chapter.sections.map((section, index) => (
            <li key={index}><a href={`#${uid}-textbook-section-${index + 1}`}>{index + 1}. {section.heading}</a></li>
          ))}
          <li><a href={`#${uid}-textbook-key-terms`}>Key terms</a></li>
          <li><a href={`#${uid}-textbook-summary`}>Chapter summary</a></li>
          <li><a href={`#${uid}-textbook-review`}>Review questions</a></li>
        </ol>
      </nav>

      <section id={`${uid}-textbook-objectives`} className="textbook-block">
        <h3>Learning objectives</h3>
        <p>After studying this chapter, you should be able to:</p>
        <ul>{chapter.objectives.map((objective, index) => <li key={index}>{objective}</li>)}</ul>
      </section>

      <section id={`${uid}-textbook-introduction`} className="textbook-block">
        <h3>Introduction</h3>
        <RichText text={chapter.introduction} className="textbook-prose" />
      </section>

      {chapter.sections.map((section, index) => (
        <section key={index} id={`${uid}-textbook-section-${index + 1}`} className="textbook-block">
          <h3>{index + 1}. {section.heading}</h3>
          <RichText text={section.body} className="textbook-prose" />
          {section.workedExample && (
            <div className="textbook-example">
              <strong>Worked example</strong>
              <RichText text={section.workedExample} className="textbook-prose" />
            </div>
          )}
          <div className="recall-checkpoint">
            <strong><Brain size={15} /> Pause and recall</strong>
            <p>{checkpoints[index]?.prompt}</p>
            <p className="recall-hint">Say or write your answer before revealing — effortful recall is what makes it stick.</p>
            {revealed[index]
              ? <div className="recall-answer"><RichText text={checkpoints[index]?.answer ?? ""} /></div>
              : <button type="button" className="button button-secondary" onClick={() => setRevealed((r) => ({ ...r, [index]: true }))}><Eye size={14} /> Reveal check</button>}
          </div>
        </section>
      ))}

      <section id={`${uid}-textbook-key-terms`} className="textbook-block">
        <h3>Key terms</h3>
        <dl className="textbook-glossary">
          {chapter.keyTerms.map((item, index) => (
            <div key={index}><dt>{item.term}</dt><dd>{item.definition}</dd></div>
          ))}
        </dl>
      </section>

      <section id={`${uid}-textbook-summary`} className="textbook-block">
        <h3>Chapter summary</h3>
        <RichText text={chapter.summary} className="textbook-prose" />
      </section>

      <section id={`${uid}-textbook-review`} className="textbook-block">
        <h3>Review questions</h3>
        <ol>{chapter.reviewQuestions.map((question, index) => <li key={index}>{question}</li>)}</ol>
        <div className="textbook-next-actions">
          <strong>Reading is not enough — retrieve it.</strong>
          <p>Turn this chapter into flashcards or a quiz from the same document (1 document credit), then review on the spaced schedule.</p>
          <div>
            <Link className="button button-primary" href="/flashcards"><Layers3 size={14} /> Make flashcards from this chapter</Link>
            <Link className="button button-secondary" href="/quizzes"><ListChecks size={14} /> Quiz me on this chapter</Link>
          </div>
        </div>
      </section>
    </article>
  );
}

export function SavedTextbookReader({ textbook }: { textbook: LocalTextbook }) {
  return <TextbookReader chapter={textbook.chapter} course={textbook.course} sourcePages={textbook.sourcePages} />;
}
