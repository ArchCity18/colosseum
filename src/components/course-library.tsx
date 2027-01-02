"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, ArrowRight, BookOpen, BookOpenText, Check, ClipboardCheck, CloudOff, Download, FileText, FolderOpen, Layers3, LoaderCircle, Pencil, Pin, RefreshCw, Search, Sparkles, Trash2, X } from "lucide-react";
import {
  assignDocumentCourse, buildCourseShelves, filterShelf, forgetDocument, isOwnDocumentPath,
  renameDocument, signedUrlRequest, UNSORTED_COURSE, type StoredDocument,
} from "@/lib/course-library";
import { activeWorkspaceUserId, readWorkspace, writeWorkspace, type WorkspaceData } from "@/lib/local-workspace";
import { OFFLINE_DISABLED_REASON, type OfflineDocumentMeta } from "@/lib/offline";
import {
  OFFLINE_DOCUMENTS_EVENT, getOfflineDocument, listOfflineDocuments, readDocumentListSnapshot,
  removeOfflineDocument, saveDocumentListSnapshot, setOfflineDocumentPinned, shouldAutoCache,
  storeOfflineDocument, touchOfflineDocument,
} from "@/lib/offline-documents";
import { useOnline } from "@/components/offline-provider";
import { createClient } from "@/lib/supabase/client";
import { SavedTextbookReader } from "@/components/textbook-reader";
import { useFocusTrap } from "@/components/use-focus-trap";
import { countLabel } from "@/lib/plural";
import { filterStudyItems } from "@/lib/study-search";
import { SectionLoading, StudySearch } from "@/components/study-search";
import { DocumentMarkdownPanel } from "@/components/document-markdown-panel";
import { documentMarkdownFor, upsertDocumentMarkdown, type DocumentMarkdown } from "@/lib/document-markdown";
import { DOCUMENT_KIND_SHORT, documentKindFromName, isSupportedDocumentName } from "@/lib/document-types";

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
  const [shelfQuery, setShelfQuery] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [viewing, setViewing] = useState<(StoredDocument & { displayName: string; course: string }) | null>(null);
  const [activeTextbook, setActiveTextbook] = useState<string | null>(null);
  const textbookDialogRef = useFocusTrap<HTMLElement>(Boolean(activeTextbook), () => setActiveTextbook(null));
  const [markdownDoc, setMarkdownDoc] = useState<(StoredDocument & { displayName: string }) | null>(null);
  const online = useOnline();
  const [offlineDocs, setOfflineDocs] = useState<OfflineDocumentMeta[]>([]);
  const [pinningPath, setPinningPath] = useState<string | null>(null);
  const offlineByPath = useMemo(() => new Map(offlineDocs.map((doc) => [doc.path, doc])), [offlineDocs]);

  useEffect(() => {
    const refresh = () => {
      const userId = activeWorkspaceUserId();
      if (!userId) { setOfflineDocs([]); return; }
      void listOfflineDocuments(userId).then(setOfflineDocs).catch(() => undefined);
    };
    refresh();
    window.addEventListener(OFFLINE_DOCUMENTS_EVENT, refresh);
    return () => window.removeEventListener(OFFLINE_DOCUMENTS_EVENT, refresh);
  }, [online]);

  useEffect(() => {
    const initial = new URLSearchParams(window.location.search).get("course");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- deep link ?course= is external state
    if (initial) setSelected(initial);
  }, []);

  useEffect(() => {
    if (previewDocuments) return;
    let active = true;
    async function load() {
      // Offline: shelves come from this device — the last document list
      // plus whatever copies are stored here. No sign-in bounce: a network
      // failure is not a sign-out.
      if (!navigator.onLine) {
        const userId = activeWorkspaceUserId();
        if (active) {
          if (userId) {
            const snapshot = readDocumentListSnapshot(userId);
            const cached = await listOfflineDocuments(userId).catch(() => []);
            const known = new Map(snapshot.map((doc) => [doc.path, doc]));
            for (const doc of cached) {
              if (!known.has(doc.path)) known.set(doc.path, { path: doc.path, name: doc.displayName, size: doc.size });
            }
            setDocuments([...known.values()]);
            setOfflineDocs(cached);
          }
          setError("");
          setLoading(false);
        }
        return;
      }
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
      else {
        const docs = (rows || []).filter((item) => item.name && isSupportedDocumentName(item.name)).map((item) => ({
          path: `${authData.user.id}/${item.name}`, name: item.name,
          size: Number(item.metadata?.size || 0), createdAt: item.created_at,
        }));
        setDocuments(docs);
        saveDocumentListSnapshot(authData.user.id, docs);
      }
      setLoading(false);
    }
    void load();
    return () => { active = false; };
  }, [previewDocuments, online, loadAttempt]);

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
  async function makeAvailableOffline(doc: StoredDocument & { displayName: string }, course: string) {
    const userId = activeWorkspaceUserId();
    if (!userId) { onNotice("Sign in to keep documents offline on this device."); return; }
    setPinningPath(doc.path);
    try {
      const cached = offlineByPath.get(doc.path);
      if (cached) {
        const ok = await setOfflineDocumentPinned(userId, doc.path, true);
        onNotice(ok ? `“${doc.displayName}” is available offline on this device.` : "Couldn't pin that offline copy — try again.");
        return;
      }
      if (!navigator.onLine) {
        onNotice("You&rsquo;re offline and this document isn't on this device yet. Pin it while online and it will read offline.");
        return;
      }
      const supabase = createClient();
      if (!supabase) { onNotice("Sign in to keep documents offline on this device."); return; }
      const { data: blob, error: downloadError } = await supabase.storage.from("colosseum-textbooks").download(doc.path);
      if (downloadError || !blob) { onNotice("Couldn't download that document for offline use. Check your connection and try again."); return; }
      const result = await storeOfflineDocument({
        userId, path: doc.path, displayName: doc.displayName, course, blob, pinned: true,
      });
      const officeNote = (documentKindFromName(doc.displayName) ?? "pdf") !== "pdf"
        ? " Its markdown reads offline; the pinned original is for download (Colosseum doesn’t fake PowerPoint/Excel rendering)."
        : "";
      onNotice(result.ok
        ? `“${doc.displayName}” is available offline on this device${result.evicted ? ` (${countLabel(result.evicted, "older recent copy", "older recent copies")} removed to make room)` : ""}.${officeNote}`
        : result.message);
    } finally {
      setPinningPath(null);
    }
  }
  async function removeOfflineCopy(doc: StoredDocument & { displayName: string }) {
    const userId = activeWorkspaceUserId();
    if (!userId) return;
    await removeOfflineDocument(userId, doc.path).catch(() => undefined);
    onNotice(`Removed the offline copy of “${doc.displayName}” from this device. It stays in your private library online.`);
  }
  async function downloadOriginal(doc: StoredDocument & { displayName: string }) {
    const userId = activeWorkspaceUserId();
    if (!navigator.onLine && userId) {
      const cached = await getOfflineDocument(userId, doc.path).catch(() => null);
      if (cached) {
        const objectUrl = URL.createObjectURL(cached.blob);
        const anchor = document.createElement("a");
        anchor.href = objectUrl; anchor.download = doc.displayName; anchor.click();
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 4000);
        return;
      }
      onNotice("You’re offline and the original isn’t pinned on this device. Its markdown still reads offline; pin the document while online to download the original offline.");
      return;
    }
    const supabase = createClient();
    if (!supabase) { onNotice("Sign in to download this document."); return; }
    const request = signedUrlRequest(doc.path, doc.displayName);
    const { data, error: signError } = await supabase.storage.from(request.bucket).createSignedUrl(request.path, request.expiresIn, request.options);
    if (signError || !data?.signedUrl) { onNotice("Couldn’t create a download link — try again."); return; }
    window.open(data.signedUrl, "_blank", "noopener");
  }
  async function removeDocument(doc: StoredDocument & { displayName: string }) {
    if (!window.confirm(`Delete “${doc.displayName}” from your private library? This can't be undone.`)) return;
    const supabase = createClient();
    if (!supabase) return;
    const { error: deleteError } = await supabase.storage.from("colosseum-textbooks").remove([doc.path]);
    if (deleteError) { onNotice(deleteError.message); return; }
    setDocuments((current) => current.filter((item) => item.path !== doc.path));
    const owner = activeWorkspaceUserId();
    if (owner) await removeOfflineDocument(owner, doc.path).catch(() => undefined);
    updateMeta(forgetDocument(readWorkspace().documentMeta ?? [], doc.path));
    onNotice(`Deleted “${doc.displayName}”.`);
  }

  const visibleShelves = filterStudyItems(shelves, shelfQuery, (item) => [item.name, item.code, item.description]);

  if (!shelf) {
    return <div className="course-library">
      <div className="privacy-callout"><FolderOpen size={16}/><span>Every document you put into Colosseum lives here, organised by course. Documents are <strong>private to your account</strong> — reading links are temporary signed links, never public.</span></div>
      {!online && <p className="offline-note"><CloudOff size={15}/><span>You&rsquo;re offline — shelves are built from this device. Documents with an <strong>Available offline</strong> badge read now; the rest need a connection.</span></p>}
      {loading && <SectionLoading label="Loading your documents…" />}
      {error && !loading && <div className="assistant-error study-error" role="alert"><span>{error}</span><button type="button" className="button button-secondary" onClick={() => { setError(""); setLoading(true); setLoadAttempt((attempt) => attempt + 1); }}><RefreshCw size={14}/> Try again</button></div>}
      {shelves.length > 0 && <StudySearch label="Search courses" placeholder="Search courses by name or code…" value={shelfQuery} onChange={setShelfQuery} resultCount={visibleShelves.length} totalCount={shelves.length} noun="course" />}
      {shelves.length ? (visibleShelves.length ? <div className="workspace-grid">{visibleShelves.map((item) => {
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
      })}</div> : <div className="section-empty"><div className="empty-state-icon"><Search size={18}/></div><h2>No courses match that search.</h2><p>Try a shorter course name or code, or clear the search to see every course again.</p><button type="button" className="button button-secondary" onClick={() => setShelfQuery("")}>Clear search</button></div>) : !loading && !error && <div className="section-empty"><div className="empty-state-icon"><BookOpen size={18}/></div><h2>Add a course to get organized.</h2><p>Create a course, then upload its documents (PDF, PPTX or XLSX) from Textbook or Flashcards — they’ll appear here under the course, ready to read in Colosseum.</p><button type="button" className="button button-primary" onClick={onCreateCourse}>Create a course</button></div>}
    </div>;
  }

  const visible = filterShelf(shelf, query);
  const uploadCourse = shelf.name === UNSORTED_COURSE ? "" : shelf.name;
  return <div className="course-library">
    <button type="button" className="back-link course-back" onClick={() => setSelected(null)}><ArrowLeft size={14}/> All courses</button>
    <div className="course-shelf-heading">
      <div><h2>{shelf.name}</h2><p>{countLabel(shelf.total, "item")} · {countLabel(shelf.documents.length, "document")} · {countLabel(shelf.textbooks.length, "chapter")} · {countLabel(shelf.decks.length, "deck")} · {countLabel(shelf.quizzes.length, "quiz", "quizzes")}</p></div>
      <div className="course-shelf-actions">
        {online ? <>
          <Link className="button button-primary" href={`/textbook${uploadCourse ? `?course=${encodeURIComponent(uploadCourse)}` : ""}`}>Upload document → chapter</Link>
          <Link className="button button-secondary" href={`/flashcards${uploadCourse ? `?course=${encodeURIComponent(uploadCourse)}` : ""}`}>Upload document → flashcards</Link>
        </> : <span className="offline-note"><CloudOff size={15}/><span>Uploads and generation need a connection — reading what&rsquo;s on this device still works.</span></span>}
      </div>
    </div>
    <StudySearch label={`Search in ${shelf.name}`} placeholder={`Search in ${shelf.name}…`} value={query} onChange={setQuery} resultCount={visible.total} totalCount={shelf.total} noun="item" />
    {query.trim() && visible.total === 0 && <div className="section-empty"><div className="empty-state-icon"><Search size={18}/></div><h2>Nothing in {shelf.name} matches that search.</h2><p>Try a shorter document, chapter, deck or quiz title, or clear the search to see everything in this course again.</p><button type="button" className="button button-secondary" onClick={() => setQuery("")}>Clear search</button></div>}

    {!(query.trim() && visible.total === 0) && <section className="course-shelf-group" aria-label="Documents">
      <h3><FileText size={16}/> Documents</h3>
      {visible.documents.length ? <div className="item-list">{visible.documents.map((doc) => {
        const offlineCopy = offlineByPath.get(doc.path);
        const readableOffline = Boolean(offlineCopy);
        return <div className="list-row course-document-row" key={doc.path}>
        <div className="activity-icon activity-resource"><FileText size={15}/></div>
        <div className="list-main"><strong>{doc.displayName}</strong><span><span className="offline-badge">{DOCUMENT_KIND_SHORT[documentKindFromName(doc.displayName) ?? "pdf"]}</span> {formatBytes(doc.size)}{doc.createdAt ? ` · ${formatDate(doc.createdAt)}` : ""} · private to your account{offlineCopy ? <> · <span className="offline-badge"><Check size={11}/>{offlineCopy.pinned ? "Available offline" : "On this device"}</span></> : null}{!online && !readableOffline ? " · needs a connection to read" : ""}{documentMarkdownFor(data.documentMeta, doc.path) ? <> · <span className="offline-badge"><FileText size={11}/>Markdown ready</span></> : null}</span></div>
        <div className="course-document-actions">
          <button type="button" className="button button-primary" disabled={!online && !readableOffline} title={!online && !readableOffline ? OFFLINE_DISABLED_REASON : undefined} onClick={() => (documentKindFromName(doc.displayName) ?? "pdf") === "pdf" ? setViewing({ ...doc, course: shelf.name }) : setMarkdownDoc(doc)}>{(documentKindFromName(doc.displayName) ?? "pdf") === "pdf" ? "Read" : "Read markdown"}</button>
          <details className="course-doc-more"><summary>Markdown, offline &amp; more</summary><div className="course-doc-more-actions">
          <button type="button" className="button button-secondary" onClick={() => setMarkdownDoc(doc)} title="View, edit or create the canonical markdown generation reads"><FileText size={13}/> Markdown</button>
          {(documentKindFromName(doc.displayName) ?? "pdf") !== "pdf" && <button type="button" className="button button-secondary" onClick={() => void downloadOriginal(doc)} title="Download the original file unchanged"><Download size={13}/> Original</button>}
          <span className="offline-doc-actions">
            {offlineCopy
              ? <button type="button" className="button button-secondary" onClick={() => void removeOfflineCopy(doc)}>Remove offline copy</button>
              : <button type="button" className="button button-secondary" disabled={!online || pinningPath === doc.path} title={!online ? OFFLINE_DISABLED_REASON : undefined} onClick={() => void makeAvailableOffline(doc, shelf.name)}><Pin size={13}/>{pinningPath === doc.path ? "Saving offline…" : "Make available offline"}</button>}
          </span>
          <label className="course-assign"><span className="sr-only">Assign {doc.displayName} to a course</span>
            <select value={shelf.name === UNSORTED_COURSE ? "" : shelf.name} onChange={(event) => assign(doc.path, event.target.value)}>
              <option value="">Unsorted</option>
              {courseNames.map((name) => <option key={name} value={name}>{name}</option>)}
              <option value="__new__">New course…</option>
            </select>
          </label>
          <button type="button" className="icon-button" aria-label={`Rename ${doc.displayName}`} onClick={() => rename(doc.path, doc.displayName)}><Pencil size={14}/></button>
          <button type="button" className="delete-button" aria-label={`Delete ${doc.displayName}`} disabled={!online} title={!online ? OFFLINE_DISABLED_REASON : undefined} onClick={() => void removeDocument(doc)}><Trash2 size={14}/></button>
          </div></details>
        </div>
      </div>;})}
      </div> : <p className="course-empty-note">{query ? "No documents match your search — chapters, decks or quizzes below may still match." : "No documents yet — upload a PDF, PowerPoint or Excel file and it will appear here. PDFs read in Colosseum; PPTX/XLSX read as markdown with the original downloadable."}</p>}
    </section>}

    {visible.textbooks.length > 0 && <section className="course-shelf-group" aria-label="Textbook chapters">
      <h3><BookOpenText size={16}/> Textbook chapters</h3>
      <div className="workspace-grid">{visible.textbooks.map((t) => <article className="item-card textbook-card" key={t.id}><span className="pill">TEXTBOOK CHAPTER</span><h3>{t.title}</h3><p>{countLabel(t.chapter.sections.length, "section")}{t.sourcePages ? ` · from ${countLabel(t.sourcePages, "page")}` : ""}</p><button type="button" className="button button-secondary" onClick={() => setActiveTextbook(t.id)}>Read chapter <ArrowRight size={14}/></button></article>)}</div>
    </section>}

    {(visible.decks.length > 0 || visible.quizzes.length > 0) && <section className="course-shelf-group" aria-label="Decks and quizzes">
      <h3><Layers3 size={16}/> Decks &amp; quizzes</h3>
      <div className="workspace-grid">
        {visible.decks.map((deck) => <article className="item-card flashcard-deck-card" key={deck.id}><span className="pill">FLASHCARD DECK</span><h3>{deck.title}</h3><p>{countLabel(deck.cards.length, "card")}</p><Link className="button button-secondary" href="/flashcards">Review deck <ArrowRight size={14}/></Link></article>)}
        {visible.quizzes.map((quiz) => <article className="item-card quiz-card" key={quiz.id}><span className="pill">{quiz.format === "essay" ? "ESSAY EXAMINATION" : "MULTIPLE CHOICE"}</span><h3>{quiz.title}</h3><p>{countLabel(quiz.questions.length, "question")}</p><Link className="button button-secondary" href="/quizzes">Sit the paper <ArrowRight size={14}/></Link></article>)}
      </div>
    </section>}

    {visible.resources.length > 0 && <section className="course-shelf-group" aria-label="Resources">
      <h3><FolderOpen size={16}/> Resources</h3>
      <div className="item-list">{visible.resources.map((r) => <div className="list-row" key={r.id}><div className="list-main"><strong>{r.name}</strong><span>{r.fileName} · {formatBytes(r.size)} · details synced to your account</span></div></div>)}</div>
    </section>}

    {shelf.total === 0 && <div className="section-empty"><div className="empty-state-icon"><BookOpen size={18}/></div><h2>Nothing here yet.</h2><p>Upload this course’s first document (PDF, PPTX or XLSX) — read it here, or turn it into a textbook chapter, flashcards and a quiz.</p><Link className="button button-primary" href={`/textbook${uploadCourse ? `?course=${encodeURIComponent(uploadCourse)}` : ""}`}>Upload a document</Link></div>}

    {markdownDoc && <DocumentMarkdownPanel
      displayName={markdownDoc.displayName}
      storagePath={markdownDoc.path}
      markdown={documentMarkdownFor(data.documentMeta, markdownDoc.path)}
      online={online}
      onSave={(markdown: DocumentMarkdown) => updateMeta(upsertDocumentMarkdown(readWorkspace().documentMeta ?? [], markdownDoc.path, markdown))}
      onClose={() => setMarkdownDoc(null)}
    />}
    {viewing && <PdfViewer document={viewing} onClose={() => setViewing(null)} />}
    {activeTextbook && (() => { const t = (data.textbooks ?? []).find((x) => x.id === activeTextbook); return t ? <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setActiveTextbook(null); }}><section ref={textbookDialogRef} tabIndex={-1} className="workflow-modal" role="dialog" aria-modal="true" aria-label="Textbook chapter"><header><h2>Textbook chapter</h2><button className="icon-button" onClick={() => setActiveTextbook(null)} aria-label="Close dialog"><X size={18}/></button></header><SavedTextbookReader textbook={t}/></section></div> : null; })()}
  </div>;
}

export function PdfViewer({ document: doc, onClose, previewUrl }: { document: StoredDocument & { displayName: string; course: string }; onClose: () => void; previewUrl?: string }) {
  const [url, setUrl] = useState(previewUrl ?? "");
  const [error, setError] = useState("");
  const [nonce, setNonce] = useState(0);
  const [source, setSource] = useState<"signed" | "offline" | "">("");
  const [offlineState, setOfflineState] = useState("");
  const online = useOnline();
  const dialogRef = useFocusTrap<HTMLDivElement>(true, onClose);

  useEffect(() => {
    if (previewUrl) return;
    let active = true;
    let objectUrl = "";
    async function open() {
      setError(""); setUrl(""); setSource("");
      const userId = activeWorkspaceUserId();
      const cached = userId ? await getOfflineDocument(userId, doc.path).catch(() => null) : null;
      if (!active) return;
      // Offline: read the on-device copy. Online: signed link as before,
      // with the cached copy as fallback if signing fails.
      if (!navigator.onLine) {
        if (cached) {
          objectUrl = URL.createObjectURL(cached.blob);
          setUrl(objectUrl); setSource("offline");
          if (userId) void touchOfflineDocument(userId, doc.path);
        } else {
          setError("You&rsquo;re offline and this document isn't stored on this device. Pin it with “Make available offline” while online to read it without a connection.");
        }
        return;
      }
      const supabase = createClient();
      if (!supabase) { if (active) setError("Sign in to read this document."); return; }
      const { data: authData } = await supabase.auth.getUser();
      if (!active) return;
      if (!authData.user || !isOwnDocumentPath(doc.path, authData.user.id)) {
        if (cached) {
          objectUrl = URL.createObjectURL(cached.blob);
          setUrl(objectUrl); setSource("offline");
        } else if (active) setError("This document isn’t in your private library.");
        return;
      }
      const request = signedUrlRequest(doc.path);
      const { data, error: signError } = await supabase.storage.from(request.bucket).createSignedUrl(request.path, request.expiresIn);
      if (!active) return;
      if (signError || !data?.signedUrl) {
        if (cached) {
          objectUrl = URL.createObjectURL(cached.blob);
          setUrl(objectUrl); setSource("offline");
          setOfflineState("Couldn't refresh the signed link — reading the copy on this device.");
        } else {
          setError("Couldn't open this document. The link may have expired — tap Refresh link.");
        }
        return;
      }
      setUrl(data.signedUrl); setSource("signed");
      // Auto-cache recently opened PDFs (size-guarded, unpinned) so the
      // last few documents read offline too. Failure is reported in the
      // reader bar, never hidden, and never blocks reading.
      if (cached) {
        setOfflineState(cached.meta.pinned ? "Available offline on this device." : "On this device for offline reading.");
        void touchOfflineDocument(authData.user.id, doc.path);
      } else if (shouldAutoCache(doc.size)) {
        setOfflineState("Saving a copy on this device for offline reading…");
        const { data: blob, error: downloadError } = await supabase.storage.from(request.bucket).download(doc.path);
        if (!active) return;
        if (downloadError || !blob) {
          setOfflineState("Couldn't save an offline copy this time — reading online still works.");
          return;
        }
        const result = await storeOfflineDocument({
          userId: authData.user.id, path: doc.path, displayName: doc.displayName,
          course: doc.course, blob, pinned: false,
        });
        if (active) setOfflineState(result.ok ? "Saved on this device — this document now reads offline too." : result.message);
      } else if (doc.size > 0) {
        setOfflineState("This document is over 25 MB, so it isn't auto-saved offline. Use “Make available offline” on the shelf to pin it.");
      }
    }
    void open();
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [doc.path, doc.displayName, doc.course, doc.size, nonce, previewUrl]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function download() {
    const userId = activeWorkspaceUserId();
    if (!navigator.onLine && userId) {
      const cached = await getOfflineDocument(userId, doc.path).catch(() => null);
      if (cached) {
        const objectUrl = URL.createObjectURL(cached.blob);
        const anchor = document.createElement("a");
        anchor.href = objectUrl; anchor.download = doc.displayName; anchor.click();
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 4000);
      }
      return;
    }
    const supabase = createClient();
    if (!supabase) return;
    const request = signedUrlRequest(doc.path, doc.displayName);
    const { data } = await supabase.storage.from(request.bucket).createSignedUrl(request.path, request.expiresIn, request.options);
    if (data?.signedUrl) window.open(data.signedUrl, "_blank", "noopener");
  }

  const courseQuery = doc.course && doc.course !== UNSORTED_COURSE ? `&course=${encodeURIComponent(doc.course)}` : "";
  return <div ref={dialogRef} tabIndex={-1} className="pdf-viewer-backdrop" role="dialog" aria-modal="true" aria-label={`Reading ${doc.displayName}`}>
    <div className="pdf-viewer">
      <header className="pdf-viewer-bar">
        <div className="pdf-viewer-title"><FileText size={16}/><strong>{doc.displayName}</strong><small>{source === "offline" ? "Private · reading the copy on this device" : "Private · temporary signed link"}{offlineState ? <> · <span className="pdf-viewer-offline-state">{offlineState}</span></> : null}</small></div>
        <div className="pdf-viewer-actions">
          {online ? <>
            <Link className="button button-secondary" href={`/textbook?document=${encodeURIComponent(doc.path)}${courseQuery}`}><BookOpenText size={14}/> Make chapter</Link>
            <Link className="button button-secondary" href={`/flashcards?document=${encodeURIComponent(doc.path)}${courseQuery}`}><Sparkles size={14}/> Flashcards + quiz</Link>
            <button type="button" className="button button-secondary" onClick={() => setNonce((n) => n + 1)}><RefreshCw size={14}/> Refresh link</button>
          </> : <span className="offline-badge"><CloudOff size={11}/> Offline copy</span>}
          <button type="button" className="button button-secondary" onClick={() => void download()}><Download size={14}/> Download</button>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close reader"><X size={18}/></button>
        </div>
      </header>
      {error ? <div className="pdf-viewer-error"><p role="alert">{error}</p>{online && <button type="button" className="button button-primary" onClick={() => setNonce((n) => n + 1)}>Refresh link</button>}</div>
        : url ? <iframe className="pdf-viewer-frame" src={url} title={doc.displayName} />
        : <p className="pdf-viewer-loading"><LoaderCircle size={16} className="pdf-spinner"/> Opening your document…</p>}
    </div>
  </div>;
}
