import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTextbookPrompt,
  chapterToMarkdown,
  chapterWordCount,
  fitsTextbookStorage,
  TEXTBOOK_CREDIT_COST,
  textbookPlanForPages,
  textbookSchemaFor,
  type TextbookChapter,
} from "./textbook";
import { parseWorkspaceData, emptyWorkspace } from "./local-workspace";

function sampleChapter(): TextbookChapter {
  return {
    title: "Loops and Accumulation",
    objectives: ["Explain loop bounds", "Trace an accumulator"],
    introduction: "Loops repeat work. ".repeat(10),
    sections: [
      { heading: "The accumulator pattern", body: "An accumulator starts at zero and grows. ".repeat(10), workedExample: "```c\nint sum = 0;\n```" },
      { heading: "Loop bounds", body: "Inclusive bounds include the last value. ".repeat(10) },
      { heading: "Common errors", body: "Off-by-one errors skip or repeat a value. ".repeat(10) },
    ],
    keyTerms: [
      { term: "Accumulator", definition: "A variable that builds up a result." },
      { term: "Loop bound", definition: "The limit controlling repetition." },
      { term: "Iteration", definition: "One pass through a loop." },
    ],
    summary: "Accumulators and bounds together produce correct totals. ".repeat(5),
    reviewQuestions: ["Why start at zero?", "What does i <= 10 include?", "Find the off-by-one error."],
  };
}

test("chapter size scales with PDF length and caps at top tier", () => {
  assert.equal(textbookPlanForPages(3).sectionsMax, 4);
  assert.equal(textbookPlanForPages(10).wordTarget, 3000);
  assert.equal(textbookPlanForPages(20).sectionsMax, 10);
  assert.equal(textbookPlanForPages(45).wordTarget, 6000);
  const top = textbookPlanForPages(200);
  assert.equal(top.sectionsMax, 14);
  assert.equal(top.wordTarget, 7000);
  assert.ok(top.maxOutputTokens <= 32768);
});

test("schema accepts a well-formed chapter, rejects truncated output", () => {
  const plan = textbookPlanForPages(4);
  assert.ok(textbookSchemaFor(plan).safeParse(sampleChapter()).success);
  const truncated = { ...sampleChapter(), sections: [sampleChapter().sections[0]] };
  assert.equal(textbookSchemaFor(plan).safeParse(truncated).success, false);
  const empty = { ...sampleChapter(), introduction: "short" };
  assert.equal(textbookSchemaFor(plan).safeParse(empty).success, false);
});

test("prompt is faithful-to-source and programme-aware", () => {
  const plan = textbookPlanForPages(20);
  const technical = buildTextbookPrompt(plan, { id: "information-technology" });
  assert.match(technical, /only ideas, facts, figures, and examples supported by the document/);
  assert.match(technical, /fenced blocks with a language tag/);
  assert.match(technical, /7-10 sections/);
  const general = buildTextbookPrompt(plan, { id: "business" });
  assert.doesNotMatch(general, /complete runnable code/);
});

test("markdown export contains every chapter part", () => {
  const md = chapterToMarkdown(sampleChapter(), "C Programming");
  for (const marker of ["# Loops and Accumulation", "## Learning objectives", "## 1. The accumulator pattern", "### Worked example", "## Key terms", "**Accumulator**", "## Chapter summary", "## Review questions", "```c"]) {
    assert.ok(md.includes(marker), marker);
  }
  assert.ok(chapterWordCount(sampleChapter()) > 100);
});

test("storage guard and workspace round-trip", () => {
  assert.equal(TEXTBOOK_CREDIT_COST, 2);
  assert.ok(fitsTextbookStorage(sampleChapter()));
  const huge = sampleChapter();
  huge.sections = Array.from({ length: 14 }, () => ({ heading: "Big", body: "word ".repeat(20000) }));
  assert.equal(fitsTextbookStorage(huge), false);

  const workspace = {
    ...emptyWorkspace(),
    textbooks: [{
      id: "t1", title: "Loops and Accumulation", course: "C Programming",
      chapter: sampleChapter(), sourcePages: 4, createdAt: new Date().toISOString(),
    }],
  };
  const parsed = parseWorkspaceData(JSON.parse(JSON.stringify(workspace)));
  assert.equal(parsed.textbooks.length, 1);
  assert.equal(parsed.textbooks[0].chapter.sections.length, 3);
  // Corrupt textbook entries are dropped, not fatal.
  const corrupt = parseWorkspaceData({ textbooks: [{ id: "x" }, null, "nope"] });
  assert.equal(corrupt.textbooks.length, 0);
});
