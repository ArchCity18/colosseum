import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { filterStudyItems, groupStudyItems, matchesStudyQuery } from "./study-search";

/**
 * UI Stage 5 contracts: quizzes, courses, textbook, groups and
 * settings share one findability pattern (search + grouping +
 * named loading/error/empty states), progressive disclosure keeps
 * the study task dominant, targets reach 44px, motion stills
 * under reduced motion, and no guilt/urgency copy sneaks in.
 */

const read = (...parts: string[]) => readFileSync(join(process.cwd(), ...parts), "utf8");
const workspace = read("src/components/workspace-section.tsx");
const courses = read("src/components/course-library.tsx");
const groups = read("src/components/study-groups.tsx");
const quiz = read("src/components/exam-quiz.tsx");
const reader = read("src/components/textbook-reader.tsx");
const studyCss = read("src/app/study-ui.css");
const groupCss = read("src/app/group-chat.css");
const motion = read("src/app/motion.css");

test("search: every term must match, case-insensitive, order kept", () => {
  const items = [
    { title: "Cell structure check-in", course: "Biology" },
    { title: "Cell division essay", course: "Biology" },
    { title: "Networks quiz", course: "Computing" },
  ];
  const fields = (item: (typeof items)[number]) => [item.title, item.course];
  assert.deepEqual(filterStudyItems(items, "bio cell", fields).map((i) => i.title),
    ["Cell structure check-in", "Cell division essay"]);
  assert.deepEqual(filterStudyItems(items, "  ", fields), items);
  assert.deepEqual(filterStudyItems(items, "zzz", fields), []);
  assert.equal(matchesStudyQuery(["Essay examination"], "essay"), true);
  assert.equal(matchesStudyQuery([undefined, null], "essay"), false);
});

test("grouping: first-seen order, blank labels get a named group", () => {
  const grouped = groupStudyItems(
    [{ course: "Biology" }, { course: "" }, { course: "Biology" }, { course: "Computing" }],
    (item) => item.course || "General practice",
  );
  assert.deepEqual(grouped.map((g) => [g.label, g.items.length]),
    [["Biology", 2], ["General practice", 1], ["Computing", 1]]);
});

test("every Stage 5 list screen searches with count and clear exit", () => {
  for (const [name, source, label] of [
    ["quizzes", workspace, "Search quizzes"],
    ["textbook", workspace, "Search textbook chapters"],
    ["courses", courses, "Search courses"],
    ["course shelf", courses, "Search in ${shelf.name}"],
    ["groups", groups, "Search study groups"],
  ] as const) {
    assert.ok(source.includes(label), `${name} missing ${label}`);
  }
  assert.match(workspace, /No quizzes match that search/);
  assert.match(workspace, /No chapters match that search/);
  assert.match(courses, /No courses match that search/);
  assert.match(courses, /matches that search/);
  assert.match(groups, /No groups match that search/);
  const search = read("src/components/study-search.tsx");
  assert.match(search, /aria-live="polite"/);
  assert.match(search, /Clear \$\{label\.toLowerCase\(\)\}/);
});

test("loading is named and busy; errors offer a retry", () => {
  assert.match(workspace, /loading: \(\) => <SectionLoading label="Loading your courses…"/);
  assert.match(workspace, /loading: \(\) => <SectionLoading label="Opening your paper…"/);
  assert.match(courses, /SectionLoading label="Loading your documents…"/);
  assert.match(courses, /Try again/);
  assert.match(groups, /SectionLoading label="Loading your study groups…"/);
  const search = read("src/components/study-search.tsx");
  assert.match(search, /aria-busy="true"/);
});

test("groups: error shown once, members disclosed, chat dominant", () => {
  // Top notice only when a list/form owns it; load-error card otherwise.
  assert.match(groups, /error && \(groups\.length > 0 \|\| showCreate \|\| showJoin\)/);
  assert.match(groups, /<details className="group-members-panel">/);
  assert.match(groups, /Members \(\{members\.length\}\)/);
  assert.match(groups, /aria-pressed=\{own\}/);
  assert.match(groups, /aria-pressed=\{kind === "chat"\}/);
  // No social-feed mechanics added.
  assert.doesNotMatch(groups, /followers|following|trending|leaderboard/i);
});

test("courses: Read is primary, secondary actions disclose", () => {
  assert.match(courses, /<details className="course-doc-more"><summary>Markdown, offline &amp; more<\/summary>/);
  assert.match(studyCss, /\.course-doc-more > summary/);
});

test("quiz: neutral review state, announced feedback, disclosed review", () => {
  assert.doesNotMatch(quiz, /"incorrect"/);
  assert.match(quiz, /quiz-feedback \$\{earned === totalMarks \? "correct" : "review"\}/);
  assert.match(quiz, /role="status" aria-live="polite"/);
  assert.match(quiz, /<details className="exam-review-details">/);
  assert.match(quiz, /role="radiogroup" aria-label="Answer choices"/);
  assert.match(quiz, /to go after this/);
  assert.match(studyCss, /\.quiz-feedback\.review/);
});

test("settings: grouped with jump nav, detail disclosed, danger named", () => {
  for (const id of ["settings-learn", "settings-security", "settings-data"]) {
    assert.ok(workspace.includes(`id="${id}"`), `missing ${id}`);
    assert.ok(workspace.includes(`href="#${id}"`), `missing jump link ${id}`);
  }
  assert.match(workspace, /Exactly what is stored where/);
  assert.match(workspace, /settings-danger/);
  assert.match(studyCss, /\.settings-jump a \{[^}]*min-height: 44px/);
});

test("textbook reader: copy failure is named with a fallback", () => {
  assert.match(reader, /Copy was blocked by this browser — use Download \.md instead/);
  assert.match(reader, /aria-live="polite"/);
});

test("44px targets on Stage 5 controls, both CSS layers", () => {
  assert.match(studyCss, /\.study-search \{[^}]*min-height: 52px/);
  assert.match(studyCss, /\.study-search-clear \{[^}]*width: 44px; height: 44px/);
  assert.doesNotMatch(studyCss, /min-height: 42px/);
  assert.match(groupCss, /\.group-reactions button \{ min-width: 44px; min-height: 44px/);
  assert.match(groupCss, /\.group-send-button \{ min-height: 44px/);
  assert.match(groupCss, /\.group-kind-switch button \{ min-height: 44px/);
  assert.match(groupCss, /\.group-member-chip select \{ min-height: 44px/);
});

test("Stage 5 motion uses tokens and stills under reduced motion", () => {
  assert.match(motion, /UI Stage 5/);
  assert.match(motion, /colosseum-skeleton/);
  const reduced = motion.slice(motion.lastIndexOf("prefers-reduced-motion: reduce"));
  assert.match(reduced, /\.section-loading-bars i/);
  assert.match(reduced, /\.quiz-feedback \{ animation: none; \}/);
});

test("offline cache bumped for the Stage 5 shell CSS", () => {
  assert.match(read("public/sw.js"), /const VERSION = "v5"/);
  assert.match(read("src/lib/offline.ts"), /OFFLINE_CACHE_VERSION = "v5"/);
});

test("no guilt, urgency or streak copy on Stage 5 screens", () => {
  for (const source of [workspace, courses, groups, quiz]) {
    assert.doesNotMatch(source, /streak|don'?t break|hurry|last chance|falling behind/i);
  }
});
