import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildStudySetPrompt,
  detectPdfPageCount,
  estimatePagesFromBytes,
  outputTokenBudget,
  resolveStudySetSize,
  studySetSizeForPages,
} from "./study-set-size";

function pdfBytes(body: string): Uint8Array {
  return new TextEncoder().encode(`%PDF-1.7\n${body}\n%%EOF`);
}

describe("study-set sizing tiers", () => {
  test("scales flashcards, MCQ and essay counts with page count", () => {
    const cases = [
      { pages: 1, flashcards: 8, mcq: [10, 2], essay: [5, 1] },
      { pages: 5, flashcards: 8, mcq: [10, 2], essay: [5, 1] },
      { pages: 6, flashcards: 12, mcq: [15, 4], essay: [6, 2] },
      { pages: 15, flashcards: 12, mcq: [15, 4], essay: [6, 2] },
      { pages: 16, flashcards: 18, mcq: [20, 6], essay: [8, 3] },
      { pages: 30, flashcards: 18, mcq: [20, 6], essay: [8, 3] },
      { pages: 31, flashcards: 24, mcq: [30, 9], essay: [10, 4] },
      { pages: 60, flashcards: 24, mcq: [30, 9], essay: [10, 4] },
      { pages: 61, flashcards: 30, mcq: [40, 12], essay: [12, 5] },
      { pages: 400, flashcards: 30, mcq: [40, 12], essay: [12, 5] },
    ] as const;
    for (const expected of cases) {
      const size = studySetSizeForPages(expected.pages);
      assert.equal(size.flashcards, expected.flashcards, `${expected.pages} pages flashcards`);
      assert.deepEqual([size.mcq.total, size.mcq.caseStudies], [...expected.mcq], `${expected.pages} pages mcq`);
      assert.deepEqual([size.essay.total, size.essay.caseStudies], [...expected.essay], `${expected.pages} pages essay`);
      assert.equal(size.mcq.direct, size.mcq.total - size.mcq.caseStudies);
      assert.equal(size.essay.direct, size.essay.total - size.essay.caseStudies);
    }
  });

  test("scenario flashcards are roughly one in four", () => {
    assert.equal(studySetSizeForPages(3).scenarioFlashcards, 2);
    assert.equal(studySetSizeForPages(10).scenarioFlashcards, 3);
    assert.equal(studySetSizeForPages(24).scenarioFlashcards, 5);
    assert.equal(studySetSizeForPages(45).scenarioFlashcards, 6);
    assert.equal(studySetSizeForPages(90).scenarioFlashcards, 8);
  });

  test("guards against nonsense page counts", () => {
    assert.equal(studySetSizeForPages(0).pages, 1);
    assert.equal(studySetSizeForPages(Number.NaN).flashcards, 8);
  });
});

describe("PDF page-count detection", () => {
  test("reads /Count from the page tree", () => {
    const bytes = pdfBytes("1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 24 >> endobj");
    assert.equal(detectPdfPageCount(bytes), 24);
  });

  test("reads /Count written before /Type in the dictionary", () => {
    const bytes = pdfBytes("2 0 obj << /Count 7 /Kids [3 0 R] /Type /Pages >> endobj");
    assert.equal(detectPdfPageCount(bytes), 7);
  });

  test("takes the root total over nested page-tree sub-counts", () => {
    const bytes = pdfBytes(
      "2 0 obj << /Type /Pages /Kids [5 0 R 6 0 R] /Count 40 >> endobj\n5 0 obj << /Type /Pages /Parent 2 0 R /Count 18 >> endobj\n6 0 obj << /Type /Pages /Parent 2 0 R /Count 22 >> endobj"
    );
    assert.equal(detectPdfPageCount(bytes), 40);
  });

  test("falls back to counting /Type /Page leaves", () => {
    const leaves = Array.from({ length: 9 }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj`).join("\n");
    assert.equal(detectPdfPageCount(pdfBytes(leaves)), 9);
  });

  test("returns null when dictionaries are compressed away", () => {
    const bytes = pdfBytes("5 0 obj << /Type /ObjStm /Length 812 /Filter /FlateDecode >> stream\nx9f3binarygarbage\nendstream endobj");
    assert.equal(detectPdfPageCount(bytes), null);
    assert.equal(detectPdfPageCount(new Uint8Array(0)), null);
  });

  test("does not mistake /Pages for a leaf page", () => {
    assert.equal(detectPdfPageCount(pdfBytes("2 0 obj << /Type /Pages /Kids [] >> endobj")), null);
  });
});

describe("byte-size fallback", () => {
  test("estimates pages at roughly 120 KB per page with a 6-page floor", () => {
    assert.equal(estimatePagesFromBytes(10 * 1024), 6);
    assert.equal(estimatePagesFromBytes(120 * 1024 * 20), 20);
    assert.equal(estimatePagesFromBytes(50 * 1024 * 1024), 427);
  });

  test("unreadable PDFs land in the 6-15 tier, not the smallest", () => {
    const size = resolveStudySetSize(pdfBytes("5 0 obj << /Type /ObjStm /Filter /FlateDecode >> stream\nzz\nendstream endobj"));
    assert.equal(size.pagesEstimated, true);
    assert.equal(size.flashcards, 12);
    assert.equal(size.mcq.total, 15);
  });

  test("detected page counts are not marked estimated", () => {
    const size = resolveStudySetSize(pdfBytes("2 0 obj << /Type /Pages /Count 45 >> endobj"));
    assert.equal(size.pages, 45);
    assert.equal(size.pagesEstimated, false);
    assert.equal(size.mcq.total, 30);
    assert.equal(size.mcq.caseStudies, 9);
  });
});

describe("generation prompt and token budget", () => {
  test("MCQ prompt states exact total, case-study and direct counts", () => {
    const prompt = buildStudySetPrompt(studySetSizeForPages(24), "multiple-choice");
    assert.match(prompt, /exactly 18 flashcards/);
    assert.match(prompt, /exactly 20 questions: exactly 6 case-study questions and exactly 14 direct questions/);
    assert.match(prompt, /case-study question opens with a short, realistic scenario of 2-4 sentences/);
    assert.match(prompt, /Spread coverage across the whole document/);
    assert.match(prompt, /do not invent textbook facts/);
  });

  test("essay prompt states exact counts and marking-guide expectations", () => {
    const prompt = buildStudySetPrompt(studySetSizeForPages(90), "essay");
    assert.match(prompt, /exactly 30 flashcards/);
    assert.match(prompt, /exactly 12 questions: exactly 5 case-study questions and exactly 7 direct questions/);
    assert.match(prompt, /marking guide/);
  });

  test("token budget grows with the tier and stays capped", () => {
    const small = outputTokenBudget(studySetSizeForPages(3), "multiple-choice");
    const large = outputTokenBudget(studySetSizeForPages(90), "multiple-choice");
    const largeEssay = outputTokenBudget(studySetSizeForPages(90), "essay");
    assert.ok(large > small);
    assert.ok(large >= 16_000, "top MCQ tier needs room for 30 cards + 40 questions");
    assert.ok(largeEssay >= 16_000, "top essay tier needs room for marking guides");
    assert.ok(large <= 32_768 && largeEssay <= 32_768);
  });
});
