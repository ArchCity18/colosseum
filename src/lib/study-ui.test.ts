import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * Study-surfaces guard (2026-12-26): the textbook / flashcards /
 * quizzes / PDF / courses polish lives in one late CSS layer.
 * These assertions pin the contracts behind it so a later layer
 * cannot silently undo them: import order, token-only colours
 * (no hardcoded cream that breaks dark mode), the saved-PDF row
 * layout that previously had no CSS at all, the wide reader
 * modal, rating/quiz state styling, phone tap targets, and the
 * offline cache bump that ships the new shell CSS.
 */

const read = (...parts: string[]) => readFileSync(join(process.cwd(), ...parts), "utf8");
const layout = read("src/app/layout.tsx");
const css = read("src/app/study-ui.css");
const sw = read("public/sw.js");
const offline = read("src/lib/offline.ts");

test("study layer loads late, responsive layer still last", () => {
  const imports = [...layout.matchAll(/import "\.\/([\w-]+)\.css";/g)].map((m) => m[1]);
  assert.ok(imports.includes("study-ui"), `css order: ${imports.join(", ")}`);
  assert.ok(imports.indexOf("study-ui") > imports.indexOf("modern"), "study-ui must override modern");
  assert.ok(imports.indexOf("study-ui") > imports.indexOf("offline"), "study-ui must override offline");
  assert.equal(imports[imports.length - 1], "mobile-responsive", `css order: ${imports.join(", ")}`);
  assert.equal(imports[imports.length - 2], "motion", `css order: ${imports.join(", ")}`);
  assert.equal(imports[imports.length - 3], "eddy-guide", `css order: ${imports.join(", ")}`);
  assert.equal(imports[imports.length - 4], "document-markdown", `css order: ${imports.join(", ")}`);
  assert.equal(imports[imports.length - 5], "study-ui", `css order: ${imports.join(", ")}`);
});

test("study layer uses theme tokens only, never hardcoded colours", () => {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(withoutComments, /#[0-9a-fA-F]{3,8}\b/, "hex colour in study-ui.css breaks a theme");
  assert.doesNotMatch(withoutComments, /\brgba?\(/, "raw rgb() in study-ui.css; use a token or color-mix");
  for (const token of ["--panel", "--ink", "--muted", "--green", "--green-soft", "--danger", "--gold-soft", "--line-strong"]) {
    assert.ok(css.includes(`var(${token})`), `study-ui.css should use ${token}`);
  }
});

test("key study surfaces keep their layout contracts", () => {
  for (const selector of [
    ".pdf-form-step", ".pdf-dropzone", ".saved-pdf-row", ".saved-pdf-meta",
    ".pdf-batch-row", ".pdf-batch-status", ".credits-indicator",
    ".exam-format-switch button.is-active", ".pdf-tier-list",
    ".textbook-saved-grid", ".textbook-reader", ".textbook-toc",
    ".flashcard-deck-progress", ".flashcard-rating-panel.is-visible",
    ".flashcard-rating-again", ".flashcard-rating-easy", ".confidence-picker",
    ".quiz-option.chosen", ".quiz-option.is-correct", ".quiz-option.is-wrong",
    ".exam-progress", ".quiz-score",
    ".course-counts", ".course-search", ".course-document-actions",
    ".pdf-viewer-bar", ".section-empty", ".privacy-callout",
    ".assistant-history-toggle", ".assistant-history-count", ".assistant-composer",
    ".council-chip.active", ".council-panel", ".council-member-tabs button.active",
    ".assistant-starters button", ".sync-pill.is-synced",
  ]) {
    assert.ok(css.includes(selector), `study-ui.css missing ${selector}`);
  }
  // Reader modal is wide enough to read in (was the generic 480px).
  assert.match(css, /\.workflow-modal:has\(\.textbook-reader\) \{ width: min\(100%, 900px\)/);
  // Rating controls appear only after the flip, not as disabled clutter.
  assert.match(css, /\.flashcard-rating-panel \{ display: none; \}/);
  // Saved-PDF names truncate instead of collapsing the row.
  assert.match(css, /\.saved-pdf-meta strong \{[^}]*text-overflow: ellipsis;/);
});

test("phone tap targets and no forced wide widths in the study layer", () => {
  const phone = css.slice(css.indexOf("@media (max-width: 790px)"));
  for (const pattern of [
    /\.delete-button, \.icon-button \{ width: 44px; height: 44px;/,
    /\.confidence-picker button, \.exam-self-mark button \{ min-height: 46px; \}/,
    /\.flashcard-rating \{ min-height: 84px;/,
    /\.section-page \.section-heading-actions > \.button \{ flex: 1 1 0; min-width: 0; min-height: 48px; \}/,
  ]) {
    assert.match(phone, pattern);
  }
  for (const match of phone.matchAll(/(?:^|[;{]\s*)(?:min-)?width:\s*(\d+)px/g)) {
    assert.ok(Number(match[1]) <= 320, `fixed width ${match[1]}px exceeds a 320px phone`);
  }
});

test("offline cache bumped past v2 in both places for the new shell CSS", () => {
  const swVersion = sw.match(/const VERSION = "(v\d+)"/)?.[1];
  const libVersion = offline.match(/OFFLINE_CACHE_VERSION = "(v\d+)"/)?.[1];
  assert.ok(swVersion && libVersion);
  assert.equal(swVersion, libVersion);
  assert.notEqual(swVersion, "v1");
  assert.notEqual(swVersion, "v2");
});

test("mobile history drawer opens even when desktop collapsed it", () => {
  // The collapsed preference syncs between devices; sections.css hides
  // the drawer at (0,3,0), outranking `.assistant-history.open` (0,2,0),
  // so the phone drawer could never open after a desktop collapse.
  assert.match(css, /@media \(max-width: 860px\)/);
  assert.match(css, /\.assistant-layout\.history-collapsed \.assistant-history\.open \{ display: flex; \}/);
  const assistant = read("src/components/study-assistant.tsx");
  assert.match(assistant, /historyCollapsed && !isMobileHistory/);
  assert.match(assistant, /aria-controls="assistant-history"/);
});

test("flashcard stage2: numbered rating keys, flip token, reduced motion", () => {
  const motion = read("src/app/motion.css");
  const study = read("src/components/flashcard-study.tsx");
  assert.match(motion, /--motion-flip: 520ms/);
  assert.match(motion, /\.flashcard-object \{ transition: transform var\(--motion-flip\)/);
  assert.match(motion, /prefers-reduced-motion: reduce[\s\S]*\.flashcard-object/);
  assert.match(study, /\["1", "2", "3", "4"\]/);
  assert.match(study, /flashcard-rating-breakdown/);
  assert.match(study, /to go/);
});
