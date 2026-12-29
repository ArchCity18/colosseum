import assert from "node:assert/strict";
import test from "node:test";
import {
  assignDocumentCourse, buildCourseShelves, documentDisplayName, filterShelf,
  forgetDocument, isOwnDocumentPath, renameDocument, signedUrlRequest, UNSORTED_COURSE,
} from "./course-library";
import { emptyWorkspace, parseWorkspaceData, type WorkspaceData } from "./local-workspace";

const doc = (name: string) => ({ path: `user-1/${name}`, name, size: 1024, createdAt: "2026-12-22T00:00:00Z" });

function workspace(partial: Partial<WorkspaceData>): WorkspaceData {
  return { ...emptyWorkspace(), ...partial };
}

test("shelves group documents and study material by course, case-insensitively", () => {
  const data = workspace({
    courses: [{ id: "c1", name: "Databases", code: "DB 301", description: "", createdAt: "2026-01-01" }],
    documentMeta: [{ path: "user-1/a.pdf", course: "databases" }],
    decks: [{ id: "d1", title: "Triggers", course: "Databases", cards: [], createdAt: "2026-01-01" }],
    quizzes: [{ id: "q1", title: "SQL check", course: "Databases", questions: [], createdAt: "2026-01-01" }],
  });
  const shelves = buildCourseShelves(data, [doc("a.pdf"), doc("b.pdf")]);
  const databases = shelves.find((s) => s.name === "Databases");
  assert.equal(databases?.code, "DB 301");
  assert.equal(databases?.documents.length, 1);
  assert.equal(databases?.decks.length, 1);
  assert.equal(databases?.quizzes.length, 1);
  assert.equal(databases?.total, 3);
  const unsorted = shelves[shelves.length - 1];
  assert.equal(unsorted.name, UNSORTED_COURSE);
  assert.equal(unsorted.documents[0].name, "b.pdf");
});

test("course names used only by material still get a shelf", () => {
  const data = workspace({
    textbooks: [{
      id: "t1", title: "Loops", course: "C Programming", createdAt: "2026-01-01",
      chapter: { title: "Loops", objectives: [], introduction: "", sections: [], keyTerms: [], summary: "", reviewQuestions: [] },
    }],
  });
  const shelves = buildCourseShelves(data, []);
  assert.equal(shelves[0].name, "C Programming");
  assert.equal(shelves[0].textbooks.length, 1);
});

test("assign, rename and forget document metadata", () => {
  let meta = assignDocumentCourse([], "user-1/a.pdf", "  Databases ");
  assert.deepEqual(meta, [{ path: "user-1/a.pdf", course: "Databases" }]);
  meta = renameDocument(meta, "user-1/a.pdf", "Triggers notes.pdf");
  assert.equal(meta[0].displayName, "Triggers notes.pdf");
  meta = assignDocumentCourse(meta, "user-1/a.pdf", "");
  assert.equal(meta[0].course, "");
  assert.equal(meta[0].displayName, "Triggers notes.pdf");
  meta = forgetDocument(meta, "user-1/a.pdf");
  assert.deepEqual(meta, []);
  assert.deepEqual(assignDocumentCourse([], "user-1/a.pdf", ""), []);
});

test("display name strips the upload uuid prefix", () => {
  assert.equal(documentDisplayName("123e4567-e89b-12d3-a456-426614174000-triggers.pdf"), "triggers.pdf");
  assert.equal(documentDisplayName("triggers.pdf"), "triggers.pdf");
});

test("search filters within a shelf", () => {
  const data = workspace({
    documentMeta: [{ path: "user-1/triggers.pdf", course: "Databases" }],
    decks: [
      { id: "d1", title: "Triggers", course: "Databases", cards: [], createdAt: "2026-01-01" },
      { id: "d2", title: "Normalisation", course: "Databases", cards: [], createdAt: "2026-01-01" },
    ],
  });
  const shelf = buildCourseShelves(data, [doc("triggers.pdf")])[0];
  const filtered = filterShelf(shelf, "trig");
  assert.equal(filtered.decks.length, 1);
  assert.equal(filtered.documents.length, 1);
  assert.equal(filterShelf(shelf, "zzz").decks.length, 0);
});

test("signed URL requests target the private bucket with a one-hour expiry", () => {
  assert.deepEqual(signedUrlRequest("user-1/a.pdf"), {
    bucket: "colosseum-textbooks", path: "user-1/a.pdf", expiresIn: 3600, options: undefined,
  });
  assert.deepEqual(signedUrlRequest("user-1/a.pdf", "a.pdf").options, { download: "a.pdf" });
});

test("only own-folder PDFs are readable documents", () => {
  assert.equal(isOwnDocumentPath("user-1/a.pdf", "user-1"), true);
  assert.equal(isOwnDocumentPath("user-2/a.pdf", "user-1"), false);
  assert.equal(isOwnDocumentPath("user-1/../user-2/a.pdf", "user-1"), false);
  assert.equal(isOwnDocumentPath("user-1/a.txt", "user-1"), false);
  assert.equal(isOwnDocumentPath("user-1/deck.pptx", "user-1"), true);
  assert.equal(isOwnDocumentPath("user-1/marks.xlsx", "user-1"), true);
  assert.equal(isOwnDocumentPath("user-1/deck.pptm", "user-1"), false);
  assert.equal(isOwnDocumentPath("user-1/sub/deck.pptx", "user-1"), false);
});

test("document metadata survives workspace parsing and junk is dropped", () => {
  const parsed = parseWorkspaceData({
    documentMeta: [
      { path: "user-1/a.pdf", course: "Databases", displayName: "Triggers.pdf" },
      { path: 42, course: "Bad" },
      "junk",
    ],
  });
  assert.deepEqual(parsed.documentMeta, [{ path: "user-1/a.pdf", course: "Databases", displayName: "Triggers.pdf" }]);
});
