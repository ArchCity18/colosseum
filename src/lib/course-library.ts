import type { LocalDeck, LocalQuiz, LocalResource, LocalTextbook, WorkspaceData } from "./local-workspace";
import { isOwnDocumentPathForKinds } from "./document-types";

export const TEXTBOOK_BUCKET = "colosseum-textbooks";
export const SIGNED_URL_TTL_SECONDS = 3600;
export const UNSORTED_COURSE = "Unsorted";

export type StoredDocument = {
  path: string;
  name: string;
  size: number;
  createdAt?: string;
};

export type DocumentMeta = {
  path: string;
  course: string;
  displayName?: string;
  markdown?: import("./document-markdown").DocumentMarkdown;
};

export type CourseShelf = {
  /** Display name; UNSORTED_COURSE for items with no course. */
  name: string;
  code: string;
  description: string;
  documents: (StoredDocument & { displayName: string })[];
  textbooks: LocalTextbook[];
  decks: LocalDeck[];
  quizzes: LocalQuiz[];
  resources: LocalResource[];
  total: number;
};

export function normalizeCourseName(value: string | undefined | null): string {
  return (value ?? "").trim().replace(/\s+/g, " ");
}

function courseKey(value: string | undefined | null): string {
  return normalizeCourseName(value).toLowerCase();
}

/** Strip the "<uuid>-" prefix Colosseum adds on upload. */
export function documentDisplayName(rawName: string): string {
  return rawName.replace(/^[0-9a-f-]{36}-/i, "");
}

/**
 * Build one shelf per course: courses the student created, plus any course
 * name already used by decks/quizzes/chapters/resources/documents, plus an
 * Unsorted shelf when anything has no course. Matching is case-insensitive
 * so "Databases" and "databases" land on the same shelf.
 */
export function buildCourseShelves(data: WorkspaceData, documents: StoredDocument[]): CourseShelf[] {
  const metaByPath = new Map((data.documentMeta ?? []).map((meta) => [meta.path, meta]));
  const shelves = new Map<string, CourseShelf>();
  const shelfFor = (rawName: string): CourseShelf => {
    const name = normalizeCourseName(rawName) || UNSORTED_COURSE;
    const key = courseKey(name);
    let shelf = shelves.get(key);
    if (!shelf) {
      shelf = { name, code: "", description: "", documents: [], textbooks: [], decks: [], quizzes: [], resources: [], total: 0 };
      shelves.set(key, shelf);
    }
    return shelf;
  };

  for (const course of data.courses) {
    const shelf = shelfFor(course.name);
    shelf.code = course.code;
    shelf.description = course.description;
  }
  for (const doc of documents) {
    const meta = metaByPath.get(doc.path);
    const shelf = shelfFor(meta?.course ?? "");
    shelf.documents.push({ ...doc, displayName: meta?.displayName?.trim() || documentDisplayName(doc.name) });
  }
  for (const textbook of data.textbooks ?? []) shelfFor(textbook.course).textbooks.push(textbook);
  for (const deck of data.decks) shelfFor(deck.course).decks.push(deck);
  for (const quiz of data.quizzes) shelfFor(quiz.course).quizzes.push(quiz);
  for (const resource of data.resources) shelfFor(resource.course).resources.push(resource);

  const result = [...shelves.values()];
  for (const shelf of result) {
    shelf.total = shelf.documents.length + shelf.textbooks.length + shelf.decks.length + shelf.quizzes.length + shelf.resources.length;
  }
  return result.sort((a, b) => {
    if (a.name === UNSORTED_COURSE) return 1;
    if (b.name === UNSORTED_COURSE) return -1;
    return a.name.localeCompare(b.name);
  });
}

export function filterShelf(shelf: CourseShelf, query: string): CourseShelf {
  const q = query.trim().toLowerCase();
  if (!q) return shelf;
  const match = (value: string) => value.toLowerCase().includes(q);
  const documents = shelf.documents.filter((doc) => match(doc.displayName));
  const textbooks = shelf.textbooks.filter((item) => match(item.title));
  const decks = shelf.decks.filter((item) => match(item.title));
  const quizzes = shelf.quizzes.filter((item) => match(item.title));
  const resources = shelf.resources.filter((item) => match(item.name) || match(item.fileName));
  return { ...shelf, documents, textbooks, decks, quizzes, resources,
    total: documents.length + textbooks.length + decks.length + quizzes.length + resources.length };
}

/** Assign (or reassign) a document to a course; empty course means Unsorted. */
export function assignDocumentCourse(meta: DocumentMeta[], path: string, course: string): DocumentMeta[] {
  const name = normalizeCourseName(course).slice(0, 200);
  const existing = meta.find((item) => item.path === path);
  if (!name && !existing?.displayName && !existing?.markdown) return meta.filter((item) => item.path !== path);
  if (existing) return meta.map((item) => (item.path === path ? { ...item, course: name } : item));
  return [...meta, { path, course: name }];
}

export function renameDocument(meta: DocumentMeta[], path: string, displayName: string): DocumentMeta[] {
  const name = displayName.trim().slice(0, 200);
  const existing = meta.find((item) => item.path === path);
  if (existing) return meta.map((item) => (item.path === path ? { ...item, displayName: name || undefined } : item));
  return name ? [...meta, { path, course: "", displayName: name }] : meta;
}

export function forgetDocument(meta: DocumentMeta[], path: string): DocumentMeta[] {
  return meta.filter((item) => item.path !== path);
}

/**
 * Shape of the signed-URL request for in-site reading. The bucket is
 * private and owner-only (migration 0003), so a signed URL is the only
 * way a document is ever addressed — never a public URL.
 */
export function signedUrlRequest(path: string, downloadName?: string) {
  return {
    bucket: TEXTBOOK_BUCKET,
    path,
    expiresIn: SIGNED_URL_TTL_SECONDS,
    options: downloadName ? { download: downloadName } : undefined,
  };
}

/** A document path is only ever "<own-user-id>/<file>" with a pdf/pptx/xlsx extension. */
export function isOwnDocumentPath(path: string, userId: string): boolean {
  return isOwnDocumentPathForKinds(path, userId);
}
