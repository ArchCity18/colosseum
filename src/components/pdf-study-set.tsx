"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Check, CloudOff, FileText, Layers3, LoaderCircle, Sparkles, Trash2, X } from "lucide-react";
import { OFFLINE_DISABLED_REASON } from "@/lib/offline";
import { LogicalOperationKeys, operationSignature } from "@/lib/idempotency-client";
import { useOnline } from "@/components/offline-provider";
import type { LocalDeck, LocalQuiz, LocalTextbook, QuizFormat } from "@/lib/local-workspace";
import type { TextbookChapter } from "@/lib/textbook";
import { TEXTBOOK_CREDIT_COST } from "@/lib/textbook";
import { TextbookReader } from "@/components/textbook-reader";
import { createClient } from "@/lib/supabase/client";
import { RichText } from "@/components/rich-text";
import { ProgrammeSelect, useProgramme } from "@/components/programme-select";
import { hasCodeBlock } from "@/lib/code-text";
import { assignDocumentCourse, forgetDocument } from "@/lib/course-library";
import {
  documentMarkdownFor, markdownQuality, upsertDocumentMarkdown, type DocumentMarkdown,
} from "@/lib/document-markdown";
import { countLabel } from "@/lib/plural";
import { CreditsIndicator, useAiCredits } from "@/components/credits-indicator";
import { PDF_CREDITS_PER_HOUR } from "@/lib/ai-credits";
import { readWorkspace, writeWorkspace } from "@/lib/local-workspace";
import {
  BATCH_CREDIT_COST, batchCreditTotal, estimatePdfPages, planBatchWithinQuota,
  runBatchSequentially, validateBatchFiles, type BatchOutput, type BatchStatus,
} from "@/lib/pdf-batch";
import {
  DOCUMENT_ACCEPT, DOCUMENT_FORMATS_COPY, DOCUMENT_KIND_SHORT, DOCUMENT_MIME_TYPES,
  documentKindFromName, documentMagicError, documentMagicMatches, isSupportedDocumentName,
} from "@/lib/document-types";

const bucket = "colosseum-textbooks";

type StoredPdf = { path: string; name: string; size: number; createdAt?: string };
type QueueItem = { id: string; file: File; contentHash?: string; status: BatchStatus; error?: string; result?: string; storedPath?: string };
type GeneratedTextbook = {
  chapter: TextbookChapter;
  generatedFrom?: "markdown" | "pdf";
  sizing?: { pages: number; pagesEstimated: boolean; sections: number; words: number; capped: boolean };
  creditsCharged?: number;
};
type GeneratedSet = {
  title: string;
  generatedFrom?: "markdown" | "pdf";
  flashcards: { front: string; back: string; topic?: string }[];
  quiz: {
    title: string;
    format: QuizFormat;
    questions: { prompt: string; options: string[]; answer: number; modelAnswer?: string; marks?: number; kind?: "case-study" | "direct"; topic?: string }[];
  };
  sizing?: { pages: number; pagesEstimated: boolean; flashcards: number; questions: number; caseStudies: number };
};

function explainStorageError(message: string) {
  if (/bucket.*not found|not found.*bucket/i.test(message)) return "Your private document library needs the latest Supabase storage migration. Apply 0003_private_textbook_storage.sql, then try again.";
  if (/mime|content type|invalid.*type/i.test(message)) return "This storage bucket doesn’t accept PowerPoint/Excel files yet — apply migration 0024_office_document_storage.sql in Supabase, then try again. PDFs still work.";
  if (/maximum allowed file size|file size limit|too large/i.test(message)) return "Supabase’s global file limit must be set to at least 50 MB for this upload.";
  return message || "The document couldn’t be saved. Please try again.";
}

export function PdfStudySet({ courses, onSave, onSaveTextbook, fixedMode, previewQueue }: { courses: string[]; onSave: (deck: LocalDeck, quiz: LocalQuiz) => void; onSaveTextbook?: (textbook: LocalTextbook) => boolean; fixedMode?: "textbook"; /** Sample queue for previews/screenshots. */ previewQueue?: { name: string; size: number }[] }) {
  const [file, setFile] = useState<File | null>(null);
  const [selectedPdf, setSelectedPdf] = useState<StoredPdf | null>(null);
  const [savedPdfs, setSavedPdfs] = useState<StoredPdf[]>([]);
  const [course, setCourse] = useState("");
  const [quizFormat, setQuizFormat] = useState<QuizFormat>("multiple-choice");
  const [generated, setGenerated] = useState<GeneratedSet | null>(null);
  const [mode, setMode] = useState<"study-set" | "textbook">(fixedMode ?? "study-set");
  const [generatedTextbook, setGeneratedTextbook] = useState<GeneratedTextbook | null>(null);
  const [textbookSaved, setTextbookSaved] = useState(false);
  const [loading, setLoading] = useState(false);
  const [storageLoading, setStorageLoading] = useState(true);
  const [storageError, setStorageError] = useState("");
  const [error, setError] = useState("");
  const [programme] = useProgramme();
  const [queue, setQueue] = useState<QueueItem[]>(() => (previewQueue ?? []).map((entry, index) => ({ id: `preview-${index}`, file: Object.defineProperty(new File(["x"], entry.name), "size", { value: entry.size }), status: "waiting" as BatchStatus, })));
  const [batchOutput, setBatchOutput] = useState<BatchOutput>(fixedMode ?? "study-set");
  const [fitWithinHour, setFitWithinHour] = useState(true);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchDone, setBatchDone] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const cancelBatch = useRef(false);
  const operationKeys = useRef(new LogicalOperationKeys());
  const online = useOnline();
  const { state: creditsState, refresh: refreshCredits } = useAiCredits("textbook_pdf");
  // Real remaining credits when known; the full hourly allowance only as a
  // planning fallback while status is loading/unavailable (server enforces).
  const creditsAvailable = creditsState.kind === "ready" ? creditsState.status.remaining : PDF_CREDITS_PER_HOUR;
  const isBatch = queue.length > 1;

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const initialCourse = params.get("course");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- deep link ?course= is external state
    if (initialCourse) setCourse(initialCourse);
  }, []);

  useEffect(() => {
    let active = true;
    async function loadSavedPdfs() {
      if (!navigator.onLine) {
        if (active) {
          setStorageError("You're offline — uploads and generation need a connection. Your decks, quizzes and chapters on this device still work.");
          setStorageLoading(false);
        }
        return;
      }
      const supabase = createClient();
      if (!supabase) {
        if (active) { setStorageError("Sign in to use your private document library."); setStorageLoading(false); }
        return;
      }
      const { data: authData, error: authError } = await supabase.auth.getUser();
      if (authError || !authData.user) {
        if (active) { setStorageError("Please sign in again to open your private document library."); setStorageLoading(false); }
        return;
      }
      const data: { name: string; metadata?: { size?: number }; created_at?: string }[] = [];
      let listError: { message: string } | null = null;
      for (let offset = 0; ; offset += 100) {
        const page = await supabase.storage.from(bucket).list(authData.user.id, {
          limit: 100, offset, sortBy: { column: "created_at", order: "desc" },
        });
        if (page.error) { listError = page.error; break; }
        data.push(...(page.data || []));
        if (!page.data || page.data.length < 100) break;
      }
      if (!active) return;
      if (listError) {
        setStorageError(explainStorageError(listError.message));
      } else {
        const pdfs = (data || []).filter((item) => item.name && isSupportedDocumentName(item.name)).map((item) => ({
          path: `${authData.user.id}/${item.name}`,
          name: item.name.replace(/^[0-9a-f-]{36}-/i, ""),
          size: Number(item.metadata?.size || 0),
          createdAt: item.created_at,
        }));
        setSavedPdfs(pdfs);
        const wanted = new URLSearchParams(window.location.search).get("document") ?? new URLSearchParams(window.location.search).get("pdf");
        const preselected = wanted ? pdfs.find((pdf) => pdf.path === wanted) : undefined;
        if (preselected) setSelectedPdf(preselected);
      }
      setStorageLoading(false);
    }
    void loadSavedPdfs();
    return () => { active = false; };
  }, [online]);

  async function uploadFileToLibrary(upload: File): Promise<StoredPdf> {
    const supabase = createClient();
    if (!supabase) throw new Error("Sign in to use your private document library.");
    const { data: authData, error: authError } = await supabase.auth.getUser();
    if (authError || !authData.user) throw new Error("Please sign in again before saving this document.");
    const kind = documentKindFromName(upload.name) ?? "pdf";
    const safeName = upload.name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/_+/g, "_").slice(-120) || `document.${kind}`;
    const path = `${authData.user.id}/${crypto.randomUUID()}-${safeName}`;
    const { error: uploadError } = await supabase.storage.from(bucket).upload(path, upload, {
      contentType: DOCUMENT_MIME_TYPES[kind],
      upsert: false,
      cacheControl: "3600",
    });
    if (uploadError) throw new Error(explainStorageError(uploadError.message));
    const stored: StoredPdf = { path, name: safeName, size: upload.size, createdAt: new Date().toISOString() };
    setSavedPdfs((current) => [stored, ...current]);
    return stored;
  }

  async function savePdfToLibrary(): Promise<StoredPdf> {
    if (selectedPdf) return selectedPdf;
    if (!file) throw new Error("Choose a PDF, PPTX or XLSX file first.");
    const stored = await uploadFileToLibrary(file);
    setSelectedPdf(stored);
    setFile(null);
    return stored;
  }

  async function addFiles(incoming: File[]) {
    setError("");
    setBatchDone(false);
    // Never mutate File objects (browsers may refuse); carry the
    // hash beside the file through validation into the queue item.
    const hashed = await Promise.all(incoming.map(async (file) => {
      let contentHash = "";
      try {
        const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
        contentHash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      } catch { contentHash = ""; }
      return { name: file.name, size: file.size, type: file.type, contentHash, file };
    }));
    const queuedHashes = queue.map((item) => item.contentHash ?? "");
    const { accepted, rejected } = validateBatchFiles(hashed, queue.map((item) => item.file.name), queuedHashes);
    const checked: { file: File; contentHash: string }[] = [];
    const problems = rejected.map((entry) => `${entry.file.name}: ${entry.reason}`);
    for (const candidate of accepted) {
      const kind = documentKindFromName(candidate.name) ?? "pdf";
      const header = new Uint8Array(await candidate.file.slice(0, 5).arrayBuffer());
      if (!documentMagicMatches(kind, header)) problems.push(`${candidate.name}: ${documentMagicError(kind)}`);
      else checked.push({ file: candidate.file, contentHash: candidate.contentHash });
    }
    if (problems.length) setError(problems.join(" "));
    if (!checked.length) return;
    setSelectedPdf(null);
    if (queue.length === 0 && checked.length === 1) { setFile(checked[0].file); return; }
    const base = queue.length === 0 && file ? [{ id: crypto.randomUUID(), file, status: "waiting" as BatchStatus }] : [];
    setFile(null);
    setQueue((current) => [...base, ...current, ...checked.map((entry) => ({ id: crypto.randomUUID(), file: entry.file, contentHash: entry.contentHash, status: "waiting" as BatchStatus }))]);
  }

  function updateQueueItem(id: string, patch: Partial<QueueItem>) {
    setQueue((current) => current.map((item) => item.id === id ? { ...item, ...patch } : item));
  }

  /**
   * Canonical markdown for generation: reuse the saved/edited markdown
   * when it passes the quality gate; otherwise extract once (no AI
   * credit), save it synced, and use it when good enough. Weak or
   * failed extraction returns undefined and generation falls back to
   * the original PDF route exactly as before.
   */
  async function markdownForGeneration(storagePath: string): Promise<{ markdown: string; markdownConfidence: number } | undefined> {
    const existing = documentMarkdownFor(readWorkspace().documentMeta, storagePath);
    if (existing && markdownQuality(existing.markdown, existing.confidence).ok) {
      return { markdown: existing.markdown, markdownConfidence: existing.confidence };
    }
    if (existing?.source === "edited") return undefined; // never overwrite the student's corrections
    try {
      const response = await fetch("/api/document-markdown", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ storagePath }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.documentMarkdown) {
        if (!storagePath.toLowerCase().endsWith(".pdf") && result.error) throw new Error(result.error);
        return undefined;
      }
      const doc = result.documentMarkdown as DocumentMarkdown;
      const workspace = readWorkspace();
      writeWorkspace({ ...workspace, documentMeta: upsertDocumentMarkdown(workspace.documentMeta ?? [], storagePath, doc) });
      return result.quality?.ok ? { markdown: doc.markdown, markdownConfidence: doc.confidence } : undefined;
    } catch {
      return undefined;
    }
  }

  async function processQueueItem(item: QueueItem, generate: boolean): Promise<string> {
    let storedPath = item.storedPath;
    if (!storedPath) {
      updateQueueItem(item.id, { status: "uploading", error: undefined });
      const stored = await uploadFileToLibrary(item.file);
      storedPath = stored.path;
      updateQueueItem(item.id, { storedPath });
      if (course.trim()) {
        const workspace = readWorkspace();
        writeWorkspace({ ...workspace, documentMeta: assignDocumentCourse(workspace.documentMeta ?? [], stored.path, course) });
      }
    }
    if (!generate || batchOutput === "library") {
      updateQueueItem(item.id, { status: "library-only", result: course.trim() ? `Filed under ${course.trim()} on your course shelf` : "Filed in your library (Unsorted)" });
      return "library";
    }
    updateQueueItem(item.id, { status: "generating" });
    const createdAt = new Date().toISOString();
    if (batchOutput === "textbook") {
      const md = await markdownForGeneration(storedPath);
      const operation = operationSignature(["textbook", item.id, storedPath, programme ?? null]);
      const response = await fetch("/api/textbook", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": operationKeys.current.keyFor(operation) }, body: JSON.stringify({ storagePath: storedPath, programme: programme ?? undefined, ...md }) });
      operationKeys.current.responseReceived(operation);
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "The textbook chapter couldn’t be created.");
      const generatedChapter = result as GeneratedTextbook;
      const saved = onSaveTextbook?.({ id: crypto.randomUUID(), title: generatedChapter.chapter.title, course, chapter: generatedChapter.chapter, sourcePages: generatedChapter.sizing?.pages, createdAt });
      if (!saved) throw new Error("Chapter generated but browser storage is full — the document is filed in your library; free space and retry.");
      updateQueueItem(item.id, { status: "done", result: `Chapter saved: “${generatedChapter.chapter.title}”` });
      return "textbook";
    }
    const md = await markdownForGeneration(storedPath);
    const operation = operationSignature(["study-set", item.id, storedPath, quizFormat, programme ?? null]);
    const response = await fetch("/api/study-set", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": operationKeys.current.keyFor(operation) }, body: JSON.stringify({ storagePath: storedPath, quizFormat, programme: programme ?? undefined, ...md }) });
    operationKeys.current.responseReceived(operation);
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "The study set couldn’t be created.");
    const set = result as GeneratedSet;
    onSave(
      { id: crypto.randomUUID(), title: set.title, course, cards: set.flashcards.map((card) => ({ id: crypto.randomUUID(), ...card })), createdAt },
      { id: crypto.randomUUID(), title: set.quiz.title, course, format: set.quiz.format, questions: set.quiz.questions, createdAt },
    );
    updateQueueItem(item.id, { status: "done", result: `Deck + quiz saved: “${set.title}” (${countLabel(set.flashcards.length, "flashcard")}, ${countLabel(set.quiz.questions.length, "question")})` });
    return "study-set";
  }

  async function runBatch(items: QueueItem[]) {
    if (batchRunning || !items.length) return;
    cancelBatch.current = false;
    setBatchRunning(true);
    setBatchDone(false);
    setError("");
    const plan = planBatchWithinQuota(items.length, batchOutput, creditsAvailable);
    let generateBudget = fitWithinHour && plan.exceedsQuota ? plan.generateCount : items.length;
    await runBatchSequentially(items, async (item) => {
      const generate = generateBudget > 0;
      if (generate && batchOutput !== "library") generateBudget -= 1;
      return processQueueItem(item, generate);
    }, {
      isCancelled: () => cancelBatch.current,
      onSettled: (index, result) => {
        if (result.status === "failed") updateQueueItem(items[index].id, { status: "failed", error: result.error });
        if (result.status === "cancelled") updateQueueItem(items[index].id, { status: "cancelled", error: undefined });
      },
    });
    setBatchRunning(false);
    setBatchDone(true);
    void refreshCredits();
  }

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if ((!file && !selectedPdf) || loading) return;
    setError("");
    setGenerated(null);
    setGeneratedTextbook(null);
    setTextbookSaved(false);
    setLoading(true);
    try {
      const stored = await savePdfToLibrary();
      if (course.trim()) {
        const workspace = readWorkspace();
        writeWorkspace({ ...workspace, documentMeta: assignDocumentCourse(workspace.documentMeta ?? [], stored.path, course) });
      }
      if (mode === "textbook") {
        const md = await markdownForGeneration(stored.path);
        const operation = operationSignature(["textbook", stored.path, programme ?? null]);
        const response = await fetch("/api/textbook", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": operationKeys.current.keyFor(operation) },
          body: JSON.stringify({ storagePath: stored.path, programme: programme ?? undefined, ...md }),
        });
        operationKeys.current.responseReceived(operation);
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "The textbook chapter couldn’t be created.");
        setGeneratedTextbook(result as GeneratedTextbook);
        return;
      }
      const md = await markdownForGeneration(stored.path);
      const operation = operationSignature(["study-set", stored.path, quizFormat, programme ?? null]);
      const response = await fetch("/api/study-set", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": operationKeys.current.keyFor(operation) },
        body: JSON.stringify({ storagePath: stored.path, quizFormat, programme: programme ?? undefined, ...md }),
      });
      operationKeys.current.responseReceived(operation);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "The study set couldn’t be created.");
      setGenerated(result as GeneratedSet);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That couldn’t be created. The document remains in your private library if it uploaded successfully.");
    } finally {
      setLoading(false);
      void refreshCredits();
    }
  }

  async function deletePdf(pdf: StoredPdf) {
    if (!confirm(`Remove “${pdf.name}” from your saved documents? This also removes it from your private library.`)) return;
    const supabase = createClient();
    if (!supabase) return;
    const { error: deleteError } = await supabase.storage.from(bucket).remove([pdf.path]);
    if (deleteError) { setError(explainStorageError(deleteError.message)); return; }
    setSavedPdfs((current) => current.filter((item) => item.path !== pdf.path));
    const ws = readWorkspace(); writeWorkspace({ ...ws, documentMeta: forgetDocument(ws.documentMeta ?? [], pdf.path) });
    if (selectedPdf?.path === pdf.path) setSelectedPdf(null);
    setError("");
  }

  function save() {
    if (!generated) return;
    const blankCard = generated.flashcards.findIndex((c) => !c.front.trim() || !c.back.trim());
    const blankQ = generated.quiz.questions.findIndex((q) => !q.prompt.trim() || (q.options?.length ? q.options.some((o) => !o.trim()) : !(q.modelAnswer ?? "").trim()));
    if (blankCard >= 0 || blankQ >= 0) { setError(blankCard >= 0 ? `Flashcard ${blankCard + 1} is blank — fill in both sides before saving.` : `Question ${blankQ + 1} is blank — fill in the prompt and every answer before saving.`); return; }
    const createdAt = new Date().toISOString();
    const deck: LocalDeck = {
      id: crypto.randomUUID(),
      title: generated.title,
      course,
      cards: generated.flashcards.map((card) => ({ id: crypto.randomUUID(), ...card })),
      createdAt,
    };
    const quiz: LocalQuiz = {
      id: crypto.randomUUID(),
      title: generated.quiz.title,
      course,
      format: generated.quiz.format,
      questions: generated.quiz.questions,
      createdAt,
    };
    onSave(deck, quiz);
  }

  function saveTextbook() {
    if (!generatedTextbook || !onSaveTextbook) return;
    const textbook: LocalTextbook = {
      id: crypto.randomUUID(),
      title: generatedTextbook.chapter.title,
      course,
      chapter: generatedTextbook.chapter,
      sourcePages: generatedTextbook.sizing?.pages,
      createdAt: new Date().toISOString(),
    };
    if (onSaveTextbook(textbook)) {
      setTextbookSaved(true);
      setError("");
    } else {
      setError("This browser’s storage is full, so the chapter couldn’t be saved here. Download or copy the markdown below, or clear old decks/quizzes and try again.");
    }
  }

  function editCard(index: number, field: "front" | "back", value: string) {
    setGenerated((current) => current ? { ...current, flashcards: current.flashcards.map((card, i) => i === index ? { ...card, [field]: value } : card) } : current);
  }

  function editQuestion(index: number, prompt: string) {
    setGenerated((current) => current ? { ...current, quiz: { ...current.quiz, questions: current.quiz.questions.map((question, i) => i === index ? { ...question, prompt } : question) } } : current);
  }

  function editModelAnswer(index: number, modelAnswer: string) {
    setGenerated((current) => current ? { ...current, quiz: { ...current.quiz, questions: current.quiz.questions.map((question, i) => i === index ? { ...question, modelAnswer } : question) } } : current);
  }

  function editCorrectAnswer(index: number, answer: number) {
    setGenerated((current) => current ? { ...current, quiz: { ...current.quiz, questions: current.quiz.questions.map((question, i) => i === index ? { ...question, answer } : question) } } : current);
  }

  function editOption(questionIndex: number, optionIndex: number, value: string) {
    setGenerated((current) => current ? { ...current, quiz: { ...current.quiz, questions: current.quiz.questions.map((question, i) => i === questionIndex ? { ...question, options: question.options.map((option, j) => j === optionIndex ? value : option) } : question) } } : current);
  }

  const selectedName = file?.name || selectedPdf?.name;

  if (generatedTextbook) {
    return <div className="pdf-study-flow"><div className="pdf-preview">
      <div className="pdf-preview-heading"><div><span className="panel-kicker">TEXTBOOK CHAPTER · READY TO REVIEW</span><h3>{generatedTextbook.chapter.title}</h3></div><button type="button" className="subtle-button" onClick={() => { if (textbookSaved || window.confirm("Discard this generated chapter? It used document credits and has not been saved yet.")) setGeneratedTextbook(null); }}>Back to my documents</button></div>
      <div className="pdf-preview-summary">
        {generatedTextbook.sizing && <span><FileText size={15}/>{generatedTextbook.sizing.pagesEstimated ? "About " : ""}{countLabel(generatedTextbook.sizing.pages, "page")}{generatedTextbook.sizing.pagesEstimated ? " (estimated)" : ""}</span>}
        <span><Layers3 size={15}/>{countLabel(generatedTextbook.chapter.sections.length, "section")} · about {(generatedTextbook.sizing?.words ?? 0).toLocaleString()} words</span>
        <span><Check size={15}/>{countLabel(generatedTextbook.creditsCharged ?? TEXTBOOK_CREDIT_COST, "document credit")} used</span>
      </div>
      {generatedTextbook.sizing?.capped && <p className="form-footnote">Your document is longer than 60 pages/slides/sheets, so this is a capped full chapter (about 7,000 words) condensed from the whole document — not a page-for-page reproduction.</p>}
      <TextbookReader chapter={generatedTextbook.chapter} course={course} sourcePages={generatedTextbook.sizing?.pages} />
      {error && <p className="assistant-error" role="alert">{error}</p>}
      {textbookSaved
        ? <p className="form-footnote">Saved — find it under “Your textbook chapters” in the <Link href="/textbook">Textbook section</Link>.</p>
        : <button type="button" className="button button-primary pdf-generate-button" onClick={saveTextbook}><Check size={15}/>Save chapter to Textbook</button>}
      <p className="form-footnote">{generatedTextbook.generatedFrom === "markdown" ? "Generated from your document’s canonical markdown (see Courses → Markdown to view or correct it). " : "Generated from your PDF only. "}Check it against the source before relying on it.</p>
    </div></div>;
  }

  return <div className="pdf-study-flow">
    {!generated ? <form className="workflow-form" onSubmit={generate}>
      {!online && <p className="offline-note" role="status"><CloudOff size={15}/><span><strong>Generation is paused offline.</strong> Uploading a document and making flashcards, quizzes or chapters needs a connection — reviewing what you already have still works.</span></p>}
      <section className="pdf-form-step" aria-label="Choose your document">
        <h3><span className="pdf-step-number">1</span>Choose your document</h3>
        {!fixedMode && <div className="pdf-upload-note"><FileText size={17}/><span>Choose a chapter PDF, lecture PowerPoint (PPTX) or Excel workbook (XLSX) and Colosseum will save it privately, convert it to markdown you can check, then draft a flashcard deck and an examination-style quiz — including case-study questions — sized to its length: longer documents get more cards and more questions.</span></div>}
        <label className={`pdf-dropzone ${dragOver ? "is-drag-over" : ""}`}
          onDragOver={(event) => { event.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(event) => { event.preventDefault(); setDragOver(false); void addFiles(Array.from(event.dataTransfer.files)); }}>
          <input type="file" accept={DOCUMENT_ACCEPT} multiple aria-label="Choose PDF, PowerPoint or Excel documents" disabled={!online} title={!online ? OFFLINE_DISABLED_REASON : undefined} onChange={(event) => { void addFiles(Array.from(event.target.files ?? [])); event.target.value = ""; }}/>
          <span className="pdf-drop-icon"><FileText size={19}/></span>
          <strong>{isBatch ? `${queue.length} documents queued — add more` : selectedName || "Choose PDF, PowerPoint or Excel documents"}</strong>
          <small>{isBatch ? "Drop more documents here, or tap to add (PDF, PPTX and XLSX can mix)" : selectedName ? `${((file?.size ?? selectedPdf?.size ?? 0) / (1024 * 1024)).toFixed(1)} MB · ${selectedPdf ? "saved privately" : "will be saved to your library"}` : `${DOCUMENT_FORMATS_COPY} · select or drop several at once, types can mix`}</small>
        </label>
        
        {queue.length > 0 && <section className="pdf-batch-queue" aria-label="Document upload queue">
          <div className="saved-pdf-heading"><strong>{countLabel(queue.length, "document")} queued</strong>
            {!batchRunning && <button type="button" className="subtle-button" onClick={() => { setQueue([]); setBatchDone(false); }}>Clear all</button>}
          </div>
          <ul className="pdf-batch-list">
            {queue.map((item) => <li key={item.id} className={`pdf-batch-row status-${item.status}`}>
              <FileText size={15}/>
              <span className="pdf-batch-meta"><strong>{item.file.name}</strong>
                <small>{DOCUMENT_KIND_SHORT[documentKindFromName(item.file.name) ?? "pdf"]} · {(item.file.size / (1024 * 1024)).toFixed(1)} MB{(documentKindFromName(item.file.name) ?? "pdf") === "pdf" ? ` · about ${countLabel(estimatePdfPages(item.file.size), "page")} (estimated)` : ""}</small>
                {item.result && <small className="pdf-batch-result">{item.result}</small>}
                {item.error && <small className="pdf-batch-error" role="alert">{item.error}</small>}
              </span>
              <span className="pdf-batch-status" aria-live="polite">
                {item.status === "waiting" && "Waiting"}
                {item.status === "uploading" && <><LoaderCircle size={13} className="pdf-spinner"/> Uploading…</>}
                {item.status === "generating" && <><LoaderCircle size={13} className="pdf-spinner"/> Generating…</>}
                {item.status === "done" && <><Check size={13}/> Done</>}
                {item.status === "library-only" && <><Check size={13}/> In library</>}
                {item.status === "failed" && "Failed"}
                {item.status === "cancelled" && "Cancelled"}
              </span>
              {!batchRunning && item.status === "failed" && <button type="button" className="button button-secondary" onClick={() => void runBatch([{ ...item, status: "waiting", error: undefined }])}>Retry</button>}
              {!batchRunning && <button type="button" className="delete-button" aria-label={`Remove ${item.file.name} from queue`} onClick={() => setQueue((current) => current.filter((entry) => entry.id !== item.id))}><X size={14}/></button>}
            </li>)}
          </ul>
          {batchDone && <p className="form-footnote" role="status">
            Batch finished: {countLabel(queue.filter((i) => i.status === "done").length, "generated item")}, {queue.filter((i) => i.status === "library-only").length} filed in library, {queue.filter((i) => i.status === "failed").length} failed, {queue.filter((i) => i.status === "cancelled").length} cancelled.
            Chapters are in the <Link href="/textbook">Textbook section</Link>, decks and quizzes in Flashcards/Quizzes, documents on the <Link href="/courses">Courses shelf</Link>{course.trim() ? ` under ${course.trim()}` : " under Unsorted"}.
          </p>}
        </section>}
        {savedPdfs.length > 0 && <section className="saved-pdf-library" aria-label="Saved documents"><div className="saved-pdf-heading"><strong>Or use a saved document</strong><small>Private to your account</small></div>{savedPdfs.map((pdf) => <div className={`saved-pdf-row ${selectedPdf?.path === pdf.path ? "selected" : ""}`} key={pdf.path}><FileText size={16}/><span className="saved-pdf-meta"><strong title={pdf.name}>{pdf.name}</strong><small>{DOCUMENT_KIND_SHORT[documentKindFromName(pdf.name) ?? "pdf"]} · {(pdf.size / (1024 * 1024)).toFixed(1)} MB</small></span><button type="button" className="button button-secondary" disabled={!online || loading} title={!online ? OFFLINE_DISABLED_REASON : undefined} onClick={() => { setFile(null); setSelectedPdf(pdf); setError(""); }}>Use</button><button type="button" className="delete-button" aria-label={`Delete ${pdf.name}`} disabled={!online || loading} title={!online ? OFFLINE_DISABLED_REASON : undefined} onClick={() => void deletePdf(pdf)}><Trash2 size={14}/></button></div>)}</section>}
        {storageLoading && <p className="form-footnote">Loading your saved documents…</p>}
        {storageError && <p className="assistant-error" role="alert">{storageError}</p>}
      </section>
      <section className="pdf-form-step" aria-label="File it under a course">
        <h3><span className="pdf-step-number">2</span>File it under a course</h3>
        <div className="pdf-file-grid">
          <label className="workflow-field"><span>Course</span><input list="pdf-course-options" value={course} onChange={(event) => setCourse(event.target.value)} placeholder="e.g. Cell biology"/><datalist id="pdf-course-options">{courses.map((name) => <option key={name} value={name}/>)}</datalist><small className="form-footnote">Files this document under Courses.</small></label>
          <ProgrammeSelect compact showWhenSet={false} />
        </div>
      </section>
      <section className="pdf-form-step" aria-label="What you get">
        <h3><span className="pdf-step-number">3</span>What you get</h3>
        <CreditsIndicator state={creditsState} label="document" />
        {isBatch && <div className="workflow-field"><span>Batch output — applies to all {queue.length} documents</span><div className="exam-format-switch pdf-batch-output" role="radiogroup" aria-label="Batch output mode">
          <button type="button" role="radio" aria-checked={batchOutput === "textbook"} className={batchOutput === "textbook" ? "is-active" : ""} onClick={() => setBatchOutput("textbook")}><strong>All textbook chapters</strong><small>{countLabel(BATCH_CREDIT_COST.textbook, "document credit")} each · auto-saved</small></button>
          <button type="button" role="radio" aria-checked={batchOutput === "study-set"} className={batchOutput === "study-set" ? "is-active" : ""} onClick={() => setBatchOutput("study-set")}><strong>All flashcards + quiz</strong><small>1 document credit each · auto-saved</small></button>
          <button type="button" role="radio" aria-checked={batchOutput === "library"} className={batchOutput === "library" ? "is-active" : ""} onClick={() => setBatchOutput("library")}><strong>Library only</strong><small>Upload and file on the course shelf · 0 credits</small></button>
        </div>
        <p className="form-footnote">Total: {countLabel(batchCreditTotal(queue.length, batchOutput), "document credit")} for {countLabel(queue.length, "document")}. Files process one at a time; one failure never stops the rest.</p>
        {planBatchWithinQuota(queue.length, batchOutput, creditsAvailable).exceedsQuota && <div className="pdf-batch-quota" role="alert">
          <p>This batch needs {countLabel(batchCreditTotal(queue.length, batchOutput), "document credit")} but you have {creditsState.kind === "ready" ? `${countLabel(creditsAvailable, "document credit")} left this hour` : `at most ${countLabel(PDF_CREDITS_PER_HOUR, "document credit")} per hour`}. You can generate the first {planBatchWithinQuota(queue.length, batchOutput, creditsAvailable).generateCount} now and file the rest in your library to generate later, or try all and let the later ones fail on quota.</p>
          <label><input type="checkbox" checked={fitWithinHour} onChange={(event) => setFitWithinHour(event.target.checked)}/> Generate what fits this hour, file the rest (recommended)</label>
        </div>}
        </div>}
        {!isBatch && !fixedMode && <><div className="workflow-field"><span>What should Colosseum make?</span><div className="exam-format-switch" role="radiogroup" aria-label="Document output mode">
          <button type="button" role="radio" aria-checked={mode === "study-set"} className={mode === "study-set" ? "is-active" : ""} onClick={() => setMode("study-set")}>
            <strong>Flashcards + quiz</strong><small>Deck and examination paper · 1 document credit</small>
          </button>
          <button type="button" role="radio" aria-checked={mode === "textbook"} className={mode === "textbook" ? "is-active" : ""} onClick={() => setMode("textbook")}>
            <strong>Textbook chapter</strong><small>Full structured chapter to read · {countLabel(TEXTBOOK_CREDIT_COST, "document credit")} · takes longer</small>
          </button>
        </div></div>
        <p className="form-footnote">Textbook chapters live in the <Link href="/textbook">Textbook section</Link> — generate and read them there.</p></>}
        {(isBatch ? batchOutput === "study-set" : mode === "study-set") && <div className="workflow-field"><span>Examination style</span><div className="exam-format-switch" role="radiogroup" aria-label="Quiz format">
          <button type="button" role="radio" aria-checked={quizFormat === "multiple-choice"} className={quizFormat === "multiple-choice" ? "is-active" : ""} onClick={() => setQuizFormat("multiple-choice")}>
            <strong>Multiple choice</strong><small>10–40 questions by document length · case studies included · A–D · instant marking</small>
          </button>
          <button type="button" role="radio" aria-checked={quizFormat === "essay"} className={quizFormat === "essay" ? "is-active" : ""} onClick={() => setQuizFormat("essay")}>
            <strong>Essay</strong><small>5–12 questions by document length · case studies included · marks · model answers</small>
          </button>
        </div></div>}
        {mode === "textbook" ? <ul className="pdf-tier-list" aria-label="How textbook chapter size scales with document length">
          <li><strong>Up to 5 pages/slides/sheets</strong><span>3–4 sections · about 1,500 words</span></li>
          <li><strong>6–15 pages/slides/sheets</strong><span>5–7 sections · about 3,000 words</span></li>
          <li><strong>16–30 pages/slides/sheets</strong><span>7–10 sections · about 4,500 words</span></li>
          <li><strong>31–60 pages/slides/sheets</strong><span>9–12 sections · about 6,000 words</span></li>
          <li><strong>61+ pages/slides/sheets</strong><span>10–14 sections · about 7,000 words (capped full chapter — very long documents are condensed, not reproduced page for page)</span></li>
        </ul> : <ul className="pdf-tier-list" aria-label="How study-set size scales with document length">
          <li><strong>Up to 5 pages/slides/sheets</strong><span>8 flashcards · 10 MCQ (2 case studies) or 5 essay (1 case study)</span></li>
          <li><strong>6–15 pages/slides/sheets</strong><span>12 flashcards · 15 MCQ (4 case) or 6 essay (2 case)</span></li>
          <li><strong>16–30 pages/slides/sheets</strong><span>18 flashcards · 20 MCQ (6 case) or 8 essay (3 case)</span></li>
          <li><strong>31–60 pages/slides/sheets</strong><span>24 flashcards · 30 MCQ (9 case) or 10 essay (4 case)</span></li>
          <li><strong>61+ pages/slides/sheets</strong><span>30 flashcards · 40 MCQ (12 case) or 12 essay (5 case)</span></li>
        </ul>}
        <p className="form-footnote">{mode === "textbook" ? `Faithful to your document only: objectives, worked examples from the material, key terms, summary, review questions. Costs ${countLabel(TEXTBOOK_CREDIT_COST, "document credit")}.` : "Size scales with your document — longer documents get more cards and more questions. Costs 1 document credit."}</p>
      </section>
      <details className="pdf-privacy-details">
        <summary>How your document is handled</summary>
        <div className="pdf-privacy-note"><span><strong>Your document is stored in your private Supabase library</strong> and converted to markdown on Colosseum’s server — no AI provider sees it for conversion. Generation reads that markdown with Google Gemini only; your documents and markdown are never sent to Groq, Qwen or DeepSeek. PowerPoint/Excel originals are never uploaded to any model. Only a PDF whose markdown fails the quality check is sent to Gemini as a temporary file (deletion requested after processing; Google auto-deletes Files API items within 48 hours). Generated cards and quiz sync to your account after you choose Save.</span><span>Files can be up to 50 MB. Macro-enabled Office files (.pptm/.xlsm) are refused and macros never run. Upload material you have permission to use, redact personal details, and review answers before relying on them.</span></div>
      </details>
      {error && <p className="assistant-error" role="alert">{error}</p>}
      {isBatch ? <>
        {batchRunning
          ? <button type="button" className="button button-secondary pdf-generate-button" onClick={() => { cancelBatch.current = true; }}>Cancel remaining files</button>
          : <button type="button" className="button button-primary pdf-generate-button" disabled={!online || storageLoading || Boolean(storageError)} title={!online ? OFFLINE_DISABLED_REASON : undefined} onClick={() => void runBatch(queue.filter((item) => item.status !== "done" && item.status !== "library-only"))}>
              <Sparkles size={15}/>{batchOutput === "library" ? `Upload ${countLabel(queue.length, "document")} to library · 0 credits` : `Process ${countLabel(queue.length, "document")} · ${countLabel(batchCreditTotal(queue.length, batchOutput), "document credit")} total`}
            </button>}
      </> : <button className="button button-primary pdf-generate-button" disabled={!online || (!file && !selectedPdf) || loading || storageLoading || Boolean(storageError)} title={!online ? OFFLINE_DISABLED_REASON : undefined}>{loading?<><LoaderCircle size={15} className="pdf-spinner"/>{mode === "textbook" ? "Writing your textbook chapter — this takes longer…" : "Saving document and creating your study set…"}</>:<><Sparkles size={15}/>{mode === "textbook" ? `Make textbook chapter · ${countLabel(TEXTBOOK_CREDIT_COST, "credit")}` : selectedPdf ? "Make flashcards and a quiz" : "Save document and make flashcards + quiz"}</>}</button>}
    </form> : <div className="pdf-preview">
      <div className="pdf-preview-heading"><div><span className="panel-kicker">READY TO REVIEW</span><h3>{generated.title}</h3></div><button type="button" className="subtle-button" onClick={() => { if (window.confirm("Discard this generated study set? It used a document credit and has not been saved yet.")) setGenerated(null); }}>Back to my documents</button></div>
      <div className="pdf-preview-summary">{generated.sizing && <span><FileText size={15}/>{generated.sizing.pagesEstimated ? "About " : ""}{countLabel(generated.sizing.pages, "page")}{generated.sizing.pagesEstimated ? " (estimated)" : ""}</span>}<span><Layers3 size={15}/>{countLabel(generated.flashcards.length, "flashcard")}</span><span><Check size={15}/>{countLabel(generated.quiz.questions.length, "quiz question")}{generated.sizing ? ` (${countLabel(generated.sizing.caseStudies, "case study", "case studies")})` : ""}</span></div>
      <div className="pdf-preview-list"><strong>Flashcards · edit before saving</strong>{generated.flashcards.map((card, index) => <article key={index}><label>Prompt<input maxLength={800} value={card.front} onChange={(event) => editCard(index, "front", event.target.value)}/></label><label>Answer<textarea rows={4} maxLength={2000} value={card.back} onChange={(event) => editCard(index, "back", event.target.value)}/></label>{hasCodeBlock(card.back) && <RichText text={card.back} className="pdf-preview-rendered" />}</article>)}</div>
      <div className="pdf-preview-list"><strong>{generated.quiz.format === "essay" ? "Essay examination" : "Multiple-choice examination"} · edit before saving</strong>{generated.quiz.questions.map((question, index) => <article key={index}><label>Question {index + 1}{question.kind === "case-study" ? " · Case study" : ""}{question.marks ? ` · ${question.marks} marks` : ""}<textarea rows={question.kind === "case-study" ? 4 : 2} maxLength={2400} value={question.prompt} onChange={(event) => editQuestion(index, event.target.value)}/></label>{generated.quiz.format === "essay" ? <label>Model answer / marking guide<textarea rows={7} maxLength={5000} value={question.modelAnswer ?? ""} onChange={(event) => editModelAnswer(index, event.target.value)}/></label> : <><div className="pdf-options-grid">{question.options.map((option, optionIndex) => <label key={optionIndex}>Choice {String.fromCharCode(65 + optionIndex)}<input maxLength={600} value={option} onChange={(event) => editOption(index, optionIndex, event.target.value)}/></label>)}</div><label>Correct answer<select value={question.answer} onChange={(event) => editCorrectAnswer(index, Number(event.target.value))}>{question.options.map((option, optionIndex) => <option key={optionIndex} value={optionIndex}>{String.fromCharCode(65 + optionIndex)} · {option}</option>)}</select></label></>}{hasCodeBlock(generated.quiz.format === "essay" ? (question.modelAnswer ?? "") : question.prompt) && <RichText text={generated.quiz.format === "essay" ? (question.modelAnswer ?? "") : question.prompt} className="pdf-preview-rendered" />}</article>)}</div>
      {error && <p className="assistant-error" role="alert">{error}</p>}
      <button type="button" className="button button-primary pdf-generate-button" onClick={save}><Check size={15}/>Save both to my study tools</button>
      <p className="form-footnote">These are drafts based on your document. Check the answers against the source.</p>
    </div>}
  </div>;
}
