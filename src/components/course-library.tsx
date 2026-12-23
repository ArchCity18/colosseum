"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, ArrowRight, BookOpen, BookOpenText, ClipboardCheck, Download, FileText, FolderOpen, Layers3, LoaderCircle, Pencil, RefreshCw, Search, Sparkles, Trash2, X } from "lucide-react";
import {
  assignDocumentCourse, buildCourseShelves, filterShelf, forgetDocument, isOwnDocumentPath,
  renameDocument, signedUrlRequest, UNSORTED_COURSE, type StoredDocument,
} from "@/lib/course-library";
import { readWorkspace, writeWorkspace, type WorkspaceData } from "@/lib/local-workspace";
import { createClient } from "@/lib/supabase/client";
import { SavedTextbookReader } from "@/components/textbook-reader";
import { countLabel } from "@/lib/plural";

function formatBytes(n: number) {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}
function formatDate(v?: string) {
  return v ? new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" }).format(new Date(v)) : "";
}

export function CourseLibrary({ data, onCreateCourse, onDeleteCourse, onNotice, previewDocuments, previewSelected }: {
  data: WorkspaceData;
  onCreateCourse: () => void;
  onDeleteCourse: (id: string) => void;
  onNotice: (message: string) => void;
  /** Sample documents for previews/tests; skips the storage fetch. */
  previewDocuments?: StoredDocument[];
  previewSelected?: string;
}) {
  const [documents, setDocuments] = useState<StoredDocument[]>(previewDocuments ?? []);
  const [loading, setLoading] = useState(!previewDocuments);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<string | null>(previewSelected ?? null);
  const [query, setQuery] = useState("");
  const [viewing, setViewing] = useState<(StoredDocument & { displayName: string; course: string }) | null>(null);
  const [activeTextbook, setActiveTextbook] = useState<string | null>(null);

  useEffect(() => {
    const initial = new URLSearchParams(window.location.search).get("course");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- deep link ?course= is external state
    if (initial) setSelected(initial);
  }, []);

  useEffect(() => {
    if (previewDocuments) return;
    let active = true;
    async function load() {
      const supabase = createClient();
      if (!supabase) { if (active) { setError("Sign in to see your private documents."); setLoading(false); } return; }
      const { data: authData, error: authError } = await supabase.auth.getUser();
      if (authError || !authData.user) { if (active) { setError("Please sign in again to open your documents."); setLoading(false); } return; }
      const rows: { name: string; metadata?: { size?: number }; created_at?: string }[] = [];
      let listError: { message: string } | null = null;
      for (let offset = 0; ; offset += 200) {
        const page = await supabase.storage.from("colosseum-textbooks").list(authData.user.id, {
          limit: 200, offset, sortBy: { column: "created_at", order: "desc" },
        });
        if (page.error) { listError = page.error; break; }
        rows.push(...(page.data || []));
        if (!page.data || page.data.length < 200) break;
      }
      if (!active) return;
      if (listError) setError(listError.message);
      else setDocuments((rows || []).filter((item) => item.name?.toLowerCase().endsWith(".pdf")).map((item) => ({
        path: `${authData.user.id}/${item.name}`, name: item.name,
        size: Number(item.metadata?.size || 0), createdAt: item.created_at,
      })));
      setLoading(false);
    }
    void load();
    return () => { active = false; };
  }, [previewDocuments]);

  const shelves = useMemo(() => buildCourseShelves(data, documents), [data, documents]);
  const shelf = selected ? shelves.find((item) => item.name.toLowerCase() === selected.toLowerCase()) : undefined;
  const courseNames = shelves.filter((item) => item.name !== UNSORTED_COURSE).map((item) => item.name);

  function updateMeta(next: WorkspaceData["documentMeta"]): boolean {
    const ok = writeWorkspace({ ...readWorkspace(), documentMeta: next });
    if (!ok) onNotice("Couldn’t save that change in this browser — storage may be full.");
    return ok;
  }
  function assign(path: string, course: string) {
    if (course === "__new__") {
      const name = window.prompt("New course name for this document:");
      if (!name?.trim()) return;
      course = name.trim();
    }
    if (updateMeta(assignDocumentCourse(readWorkspace().documentMeta ?? [], path, course.slice(0, 200))))
      onNotice(course ? `Moved to ${course}.` : "Moved to Unsorted.");
  }
  function rename(path: string, current: string) {
    const name = window.prompt("Document name:", current);
    if (name === null) return;
    updateMeta(renameDocument(readWorkspace().documentMeta ?? [], path, name));
  }
  async function removeDocument(doc: StoredDocument & { displayName: string }) {
    if (!window.confirm(`Delete “${doc.displayName}” from your private library? This can't be undone.`)) return;
    const supabase = createClient();
    if (!supabase) return;
    const { error: deleteError } = await supabase.storage.from("colosseum-textbooks").remove([doc.path]);
    if (deleteError) { onNotice(deleteError.message); return; }
    setDocuments((current) => current.filter((item) => item.path !== doc.path));
    updateMeta(forgetDocument(readWorkspace().documentMeta ?? [], doc.path));
    onNotice(`Deleted “${doc.displayName}”.`);
  }

  if (!shelf) {
    return <div className="course-library">
      <div className="privacy-callout"><FolderOpen size={16}/><span>Every document you put into Colosseum lives here, organised by course. Documents are <strong>private to your account</strong> — reading links are temporary signed links, never public.</span></div>
      {loading && <p className="form-footnote"><LoaderCircle size={14} className="pdf-spinner"/> Loading your documents…</p>}
      {error && <p className="assistant-error" role="alert">{error}</p>}
      {shelves.length ? <div className="workspace-grid">{shelves.map((item) => {
        const course = data.courses.find((c) => c.name.toLowerCase() === item.name.toLowerCase());
        return <article className="item-card course-card" key={item.name}>
          <div className="item-card-top"><BookOpen size={18}/>{course && <button className="delete-button" aria-label={`Delete course ${item.name}`} onClick={() => onDeleteCourse(course.id)}><Trash2 size={14}/></button>}</div>
          <button type="button" className="course-card-open" onClick={() => { setSelected(item.name); setQuery(""); }}>
            <h3>{item.name}</h3>
            <span className="pill">{item.code || (item.name === UNSORTED_COURSE ? "NEEDS A COURSE" : "COURSE")}</span>
            <p>{item.description || (item.name === UNSORTED_COURSE ? "Documents and study material not assigned to a course yet." : "Documents, chapters, decks and quizzes for this course.")}</p>
            <div className="course-counts">
              <span><FileText size={13}/>{countLabel(item.documents.length, "document")}</span>
              <span><BookOpenText size={13}/>{countLabel(item.textbooks.length, "chapter")}</span>
              <span><Layers3 size={13}/>{countLabel(item.decks.length, "deck")}</span>
              <span><ClipboardCheck size={13}/>{countLabel(item.quizzes.length, "quiz", "quizzes")}</span>
            </div>
            <span className="course-open-link">Open course <ArrowRight size={14}/></span>
          </button>
        </article>;
      })}</div> : !loading && <div className="section-empty"><div className="empty-state-icon"><BookOpen size={18}/></div><h2>Add a course to get organized.</h2><p>Create a course, then upload its PDFs from Textbook or Flashcards — they’ll appear here under the course, ready to read in Colosseum.</p><button type="button" className="button button-primary" onClick={onCreateCourse}>Create a course</button></div>}
    </div>;
  }

  const visible = filterShelf(shelf, query);
  const uploadCourse = shelf.name === UNSORTED_COURSE ? "" : shelf.name;
  return <div className="course-library">
    <button type="button" className="back-link course-back" onClick={() => setSelected(null)}><ArrowLeft size={14}/> All courses</button>
    <div className="course-shelf-heading">
      <div><h2>{shelf.name}</h2><p>{countLabel(shelf.total, "item")} · {countLabel(shelf.documents.length, "document")} · {countLabel(shelf.textbooks.length, "chapter")} · {countLabel(shelf.decks.length, "deck")} · {countLabel(shelf.quizzes.length, "quiz", "quizzes")}</p></div>
      <div className="course-shelf-actions">
        <Link className="button button-secondary" href={`/textbook${uploadCourse ? `?course=${encodeURIComponent(uploadCourse)}` : ""}`}>Upload PDF → chapter</Link>
        <Link className="button button-secondary" href={`/flashcards${uploadCourse ? `?course=${encodeURIComponent(uploadCourse)}` : ""}`}>Upload PDF → flashcards</Link>
      </div>
    </div>
    <label className="course-search"><Search size={15}/><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={`Search in ${shelf.name}…`} aria-label={`Search in ${shelf.name}`}/></label>

    <section className="course-shelf-group" aria-label="Documents">
      <h3><FileText size={16}/> Documents</h3>
      {visible.documents.length ? <div className="item-list">{visible.documents.map((doc) => <div className="list-row course-document-row" key={doc.path}>
        <div className="activity-icon activity-resource"><FileText size={15}/></div>
        <div className="list-main"><strong>{doc.displayName}</strong><span>{formatBytes(doc.size)}{doc.createdAt ? ` · ${formatDate(doc.createdAt)}` : ""} · private to your account</span></div>
        <div className="course-document-actions">
          <button type="button" className="button button-primary" onClick={() => setViewing({ ...doc, course: shelf.name })}>Read</button>
          <label className="course-assign"><span className="sr-only">Assign {doc.displayName} to a course</span>
            <select value={shelf.name === UNSORTED_COURSE ? "" : shelf.name} onChange={(event) => assign(doc.path, event.target.value)}>
              <option value="">Unsorted</option>
              {courseNames.map((name) => <option key={name} value={name}>{name}</option>)}
              <option value="__new__">New course…</option>
            </select>
          </label>
          <button type="button" className="icon-button" aria-label={`Rename ${doc.displayName}`} onClick={() => rename(doc.path, doc.displayName)}><Pencil size={14}/></button>
          <button type="button" className="delete-button" aria-label={`Delete ${doc.displayName}`} onClick={() => void removeDocument(doc)}><Trash2 size={14}/></button>
        </div>
      </div>)}</div> : <p className="course-empty-note">{query ? "No documents match your search." : "No documents yet — upload a PDF and it will appear here to read in Colosseum."}</p>}
    </section>

    {visible.textbooks.length > 0 && <section className="course-shelf-group" aria-label="Textbook chapters">
      <h3><BookOpenText size={16}/> Textbook chapters</h3>
      <div className="workspace-grid">{visible.textbooks.map((t) => <article className="item-card" key={t.id}><span className="pill">TEXTBOOK CHAPTER</span><h3>{t.title}</h3><p>{countLabel(t.chapter.sections.length, "section")}{t.sourcePages ? ` · from ${countLabel(t.sourcePages, "page")}` : ""}</p><button type="button" className="button button-secondary" onClick={() => setActiveTextbook(t.id)}>Read chapter <ArrowRight size={14}/></button></article>)}</div>
    </section>}

    {(visible.decks.length > 0 || visible.quizzes.length > 0) && <section className="course-shelf-group" aria-label="Decks and quizzes">
      <h3><Layers3 size={16}/> Decks &amp; quizzes</h3>
      <div className="workspace-grid">
        {visible.decks.map((deck) => <article className="item-card" key={deck.id}><span className="pill">FLASHCARD DECK</span><h3>{deck.title}</h3><p>{countLabel(deck.cards.length, "card")}</p><Link className="button button-secondary" href="/flashcards">Review deck <ArrowRight size={14}/></Link></article>)}
        {visible.quizzes.map((quiz) => <article className="item-card" key={quiz.id}><span className="pill">{quiz.format === "essay" ? "ESSAY EXAMINATION" : "MULTIPLE CHOICE"}</span><h3>{quiz.title}</h3><p>{countLabel(quiz.questions.length, "question")}</p><Link className="button button-secondary" href="/quizzes">Sit the paper <ArrowRight size={14}/></Link></article>)}
      </div>
    </section>}

    {visible.resources.length > 0 && <section className="course-shelf-group" aria-label="Resources">
      <h3><FolderOpen size={16}/> Resources</h3>
      <div className="item-list">{visible.resources.map((r) => <div className="list-row" key={r.id}><div className="list-main"><strong>{r.name}</strong><span>{r.fileName} · {formatBytes(r.size)} · details saved in this browser</span></div></div>)}</div>
    </section>}

    {shelf.total === 0 && <div className="section-empty"><div className="empty-state-icon"><BookOpen size={18}/></div><h2>Nothing here yet.</h2><p>Upload this course’s first PDF — read it here, or turn it into a textbook chapter, flashcards and a quiz.</p><Link className="button button-primary" href={`/textbook${uploadCourse ? `?course=${encodeURIComponent(uploadCourse)}` : ""}`}>Upload a PDF</Link></div>}

    {viewing && <PdfViewer document={viewing} onClose={() => setViewing(null)} />}
    {activeTextbook && (() => { const t = (data.textbooks ?? []).find((x) => x.id === activeTextbook); return t ? <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setActiveTextbook(null); }}><section className="workflow-modal" role="dialog" aria-modal="true" aria-label="Textbook chapter"><header><h2>Textbook chapter</h2><button className="icon-button" onClick={() => setActiveTextbook(null)} aria-label="Close dialog"><X size={18}/></button></header><SavedTextbookReader textbook={t}/></section></div> : null; })()}
  </div>;
}

export function PdfViewer({ document: doc, onClose, previewUrl }: { document: StoredDocument & { displayName: string; course: string }; onClose: () => void; previewUrl?: string }) {
  const [url, setUrl] = useState(previewUrl ?? "");
  const [error, setError] = useState("");
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (previewUrl) return;
    let active = true;
    async function sign() {
      setError(""); setUrl("");
      const supabase = createClient();
      if (!supabase) { if (active) setError("Sign in to read this document."); return; }
      const { data: authData } = await supabase.auth.getUser();
      if (!authData.user || !isOwnDocumentPath(doc.path, authData.user.id)) {
        if (active) setError("This document isn’t in your private library.");
        return;
      }
      const request = signedUrlRequest(doc.path);
      const { data, error: signError } = await supabase.storage.from(request.bucket).createSignedUrl(request.path, request.expiresIn);
      if (!active) return;
      if (signError || !data?.signedUrl) setError("Couldn't open this document. The link may have expired — tap Refresh link.");
      else setUrl(data.signedUrl);
    }
    void sign();
    return () => { active = false; };
  }, [doc.path, nonce, previewUrl]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function download() {
    const supabase = createClient();
    if (!supabase) return;
    const request = signedUrlRequest(doc.path, doc.displayName);
    const { data } = await supabase.storage.from(request.bucket).createSignedUrl(request.path, request.expiresIn, request.options);
    if (data?.signedUrl) window.open(data.signedUrl, "_blank", "noopener");
  }

  const courseQuery = doc.course && doc.course !== UNSORTED_COURSE ? `&course=${encodeURIComponent(doc.course)}` : "";
  return <div className="pdf-viewer-backdrop" role="dialog" aria-modal="true" aria-label={`Reading ${doc.displayName}`}>
    <div className="pdf-viewer">
      <header className="pdf-viewer-bar">
        <div className="pdf-viewer-title"><FileText size={16}/><strong>{doc.displayName}</strong><small>Private · temporary signed link</small></div>
        <div className="pdf-viewer-actions">
          <Link className="button button-secondary" href={`/textbook?pdf=${encodeURIComponent(doc.path)}${courseQuery}`}><BookOpenText size={14}/> Make chapter</Link>
          <Link className="button button-secondary" href={`/flashcards?pdf=${encodeURIComponent(doc.path)}${courseQuery}`}><Sparkles size={14}/> Flashcards + quiz</Link>
          <button type="button" className="button button-secondary" onClick={() => setNonce((n) => n + 1)}><RefreshCw size={14}/> Refresh link</button>
          <button type="button" className="button button-secondary" onClick={() => void download()}><Download size={14}/> Download</button>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close reader"><X size={18}/></button>
        </div>
      </header>
      {error ? <div className="pdf-viewer-error"><p role="alert">{error}</p><button type="button" className="button button-primary" onClick={() => setNonce((n) => n + 1)}>Refresh link</button></div>
        : url ? <iframe className="pdf-viewer-frame" src={url} title={doc.displayName} />
        : <p className="pdf-viewer-loading"><LoaderCircle size={16} className="pdf-spinner"/> Opening your document…</p>}
    </div>
  </div>;
}
