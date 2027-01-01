"use client";

import { useState } from "react";
import { Check, CloudOff, Copy, Download, FileText, LoaderCircle, Pencil, RefreshCw, X } from "lucide-react";
import { RichText } from "@/components/rich-text";
import { useFocusTrap } from "@/components/use-focus-trap";
import {
  confidenceWarning,
  editedDocumentMarkdown,
  markdownQuality,
  tokenComparison,
  type DocumentMarkdown,
} from "@/lib/document-markdown";
import { OFFLINE_DISABLED_REASON } from "@/lib/offline";
import { DOCUMENT_KIND_LABELS, documentKindFromName } from "@/lib/document-types";

/**
 * Canonical markdown for one library document: view, edit/correct,
 * re-extract, download. The original PDF stays in the library —
 * markdown is the reusable, correctable text layer on top of it.
 * Viewing/editing works offline (edits sync when reconnected);
 * extraction needs a connection.
 */
export function DocumentMarkdownPanel({
  displayName,
  storagePath,
  markdown: saved,
  online,
  onSave,
  onClose,
  previewMarkdown,
}: {
  displayName: string;
  storagePath: string;
  markdown?: DocumentMarkdown;
  online: boolean;
  onSave: (markdown: DocumentMarkdown) => boolean;
  onClose: () => void;
  /** Sample markdown for previews/screenshots; skips extraction. */
  previewMarkdown?: DocumentMarkdown;
}) {
  const initial = previewMarkdown ?? saved;
  const [current, setCurrent] = useState<DocumentMarkdown | undefined>(initial);
  const [draft, setDraft] = useState(initial?.markdown ?? "");
  const [editing, setEditing] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [copied, setCopied] = useState(false);

  async function extract() {
    if (extracting || !online) return;
    setExtracting(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/document-markdown", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ storagePath }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "That document couldn’t be converted to markdown.");
      const doc = result.documentMarkdown as DocumentMarkdown;
      setCurrent(doc);
      setDraft(doc.markdown);
      setEditing(false);
      const savedOk = onSave(doc);
      setNotice(
        savedOk
          ? result.quality?.ok
            ? "Markdown saved and synced. Flashcards, quizzes and chapters will now read this markdown."
            : kind === "pdf"
              ? `Markdown saved, but generation will keep using the original PDF: ${(result.quality?.reasons ?? []).join("; ")}.`
              : `Markdown saved, but it is not generation-ready yet: ${(result.quality?.reasons ?? []).join("; ")}. Correct it below — Office originals are never sent to a model as a fallback.`
          : "Markdown extracted, but this browser’s storage is full so it could not be saved here. Download the .md below.",
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That document couldn’t be converted to markdown.");
    } finally {
      setExtracting(false);
    }
  }

  function saveEdits() {
    if (!current) return;
    const edited = editedDocumentMarkdown(current, draft, new Date().toISOString());
    setCurrent(edited);
    setEditing(false);
    setNotice(onSave(edited)
      ? "Your corrected markdown is saved and will sync to your other devices. Generation reads your corrected text."
      : "This browser’s storage is full, so your edits could not be saved here. Download the .md below.");
  }

  function download() {
    const blob = new Blob([draft], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = displayName.replace(/\.(pdf|pptx|xlsx)$/i, "") + ".md";
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(draft);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }

  const dialogRef = useFocusTrap<HTMLElement>(true, onClose);
  const kind = documentKindFromName(displayName) ?? "pdf";
  const kindLabel = DOCUMENT_KIND_LABELS[kind];
  const quality = current ? markdownQuality(draft, current.confidence) : null;
  const comparison = current ? tokenComparison(draft, current.sourceTokenEstimate) : null;
  const warning = current ? confidenceWarning(current.confidence) : null;

  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <section ref={dialogRef} tabIndex={-1} className="workflow-modal document-markdown-modal" role="dialog" aria-modal="true" aria-label={`Markdown for ${displayName}`}>
        <header>
          <h2><FileText size={16} /> Markdown · {displayName}</h2>
          <button className="icon-button" onClick={onClose} aria-label="Close markdown panel"><X size={18} /></button>
        </header>

        <p className="form-footnote">
          Colosseum converts the {kindLabel} to markdown once — {kind === "pptx" ? "slides, bullets, tables and speaker notes" : kind === "xlsx" ? "sheets, tables, formulas with their cached values and merged cells" : "headings, lists, tables, code and equations"} as text you can
          check and correct. The original stays in your library and can be downloaded unchanged. Flashcards, quizzes and textbook chapters then
          read this markdown{kind === "pdf" ? " instead of re-sending the PDF to the AI each time" : " — the original Office file is never uploaded to any AI model"}. Extraction happens on Colosseum’s
          server and uses no AI credits.
        </p>

        {!current && (
          <div className="document-markdown-empty">
            <p>No markdown yet for this document.</p>
            <button
              type="button"
              className="button button-primary"
              disabled={!online || extracting}
              title={!online ? OFFLINE_DISABLED_REASON : undefined}
              onClick={() => void extract()}
            >
              {extracting ? <><LoaderCircle size={14} className="pdf-spinner" /> Converting…</> : "Convert PDF to markdown"}
            </button>
            {!online && <p className="offline-note"><CloudOff size={15} /><span>Conversion needs a connection. Saved markdown still reads and edits offline.</span></p>}
          </div>
        )}

        {current && (
          <>
            <div className="document-markdown-meta">
              <span className="pill">{current.source === "edited" ? "EDITED BY YOU" : current.source === "photo" ? "FROM PHOTO" : current.source === "pptx" ? "FROM POWERPOINT" : current.source === "xlsx" ? "FROM EXCEL" : "FROM DIGITAL PDF"}</span>
              <span>{Math.round(current.confidence * 100)}% extraction confidence</span>
              {current.units ?? current.pages ? <span>{current.units ?? current.pages} {current.unitKind ?? "page"}{(current.units ?? current.pages) === 1 ? "" : "s"}</span> : null}
              <span>{quality?.ok ? "Generation reads this markdown" : kind === "pdf" ? "Generation falls back to the PDF" : "Not generation-ready — correct it below"}</span>
            </div>
            {comparison && <p className="document-markdown-tokens">{comparison.summary} <em>(estimates)</em></p>}
            {warning && <p className="assistant-notice" role="status">{warning}</p>}
            {current.warnings && current.warnings.length > 0 && (
              <p className="assistant-notice" role="status">Conversion notes: {current.warnings.join(" ")}</p>
            )}
            {quality && !quality.ok && (
              <p className="assistant-notice" role="status">
                {kind === "pdf"
                  ? `Why generation still uses the PDF: ${quality.reasons.join("; ")}. Correct the markdown below or keep the PDF route.`
                  : `Why generation is paused for this file: ${quality.reasons.join("; ")}. Correct the markdown below — no credits are charged while it is not ready.`}
              </p>
            )}

            <div className="document-markdown-actions">
              <button type="button" className="button button-secondary" onClick={() => setEditing((v) => !v)}>
                <Pencil size={13} /> {editing ? "Preview" : "Edit / correct"}
              </button>
              {editing && (
                <button type="button" className="button button-primary" onClick={saveEdits}>
                  <Check size={13} /> Save corrected markdown
                </button>
              )}
              <button
                type="button"
                className="button button-secondary"
                disabled={!online || extracting}
                title={!online ? OFFLINE_DISABLED_REASON : undefined}
                onClick={() => void extract()}
              >
                {extracting ? <LoaderCircle size={13} className="pdf-spinner" /> : <RefreshCw size={13} />} Re-extract from {kindLabel}
              </button>
              <button type="button" className="button button-secondary" onClick={download}><Download size={13} /> Download .md</button>
              <button type="button" className="button button-secondary" onClick={() => void copy()}>
                {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "Copied" : "Copy"}
              </button>
            </div>

            {editing ? (
              <label className="document-markdown-editor">
                <span className="sr-only">Edit markdown for {displayName}</span>
                <textarea
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  rows={18}
                  spellCheck={false}
                  aria-label={`Markdown text for ${displayName}`}
                />
              </label>
            ) : (
              <div className="document-markdown-preview">
                <RichText text={draft} />
              </div>
            )}
          </>
        )}

        {error && <p className="assistant-error" role="alert">{error}</p>}
        {notice && <p className="assistant-notice" role="status">{notice}</p>}
      </section>
    </div>
  );
}
