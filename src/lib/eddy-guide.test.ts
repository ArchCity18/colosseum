import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  GUIDE_STEPS,
  GUIDE_VERSION,
  decideGuidePresentation,
  guideStateFor,
  parseGuideState,
  workspaceHasStudyContent,
} from "./eddy-guide";
import { parseWorkspaceData } from "./local-workspace";
import { VALUE_SECTIONS, WORKSPACE_SECTIONS, joinWorkspace, splitWorkspace } from "./workspace-sync";

test("guide: new student gets the tour, existing gets one gentle offer", () => {
  assert.equal(decideGuidePresentation(undefined, false), "tour");
  assert.equal(decideGuidePresentation(undefined, true), "offer");
  for (const status of ["completed", "dismissed", "offered"] as const) {
    assert.equal(decideGuidePresentation(guideStateFor(status), false), "none");
    assert.equal(decideGuidePresentation(guideStateFor(status), true), "none");
  }
  // A future tour version may re-offer; the current one never nags.
  const old = { status: "completed" as const, version: GUIDE_VERSION - 1, updatedAt: "2026-01-01T00:00:00.000Z" };
  if (GUIDE_VERSION > 1) assert.equal(decideGuidePresentation(old, true), "offer");
});

test("guide: state parses strictly and round-trips through sync sections", () => {
  const state = guideStateFor("dismissed", new Date("2027-01-01T00:00:00.000Z"));
  assert.deepEqual(parseGuideState(state), state);
  assert.equal(parseGuideState({ status: "maybe", version: 1, updatedAt: "x" }), undefined);
  assert.equal(parseGuideState({ status: "completed", version: -1, updatedAt: "x" }), undefined);
  assert.equal(parseGuideState("completed"), undefined);
  assert.ok((WORKSPACE_SECTIONS as readonly string[]).includes("guideState"));
  assert.ok(VALUE_SECTIONS.includes("guideState"));
  const data = parseWorkspaceData({ guideState: state });
  assert.deepEqual(data.guideState, state);
  const joined = joinWorkspace(splitWorkspace(data));
  assert.deepEqual(joined.guideState, state);
});

test("guide: established-workspace detection", () => {
  assert.equal(workspaceHasStudyContent({}), false);
  assert.equal(workspaceHasStudyContent({ decks: [] }), false);
  assert.equal(workspaceHasStudyContent({ decks: [{}] }), true);
  assert.equal(workspaceHasStudyContent({ documentMeta: [{}] }), true);
});

test("guide: steps cover the navigation complaints, plainly worded", () => {
  const ids = GUIDE_STEPS.map((step) => step.id);
  for (const id of ["welcome", "overview", "upload", "flashcards", "quizzes", "assistant", "courses", "offline-sync", "credits", "more-places", "ask-eddy"]) {
    assert.ok(ids.includes(id), `missing step ${id}`);
  }
  assert.match(GUIDE_STEPS[0].title, /Hello, this is Eddy\. Welcome to Colosseum\./);
  const allCopy = GUIDE_STEPS.map((step) => `${step.title} ${step.body}`).join(" ");
  assert.doesNotMatch(allCopy, /\*\*|__|^#|```/m, "no raw markdown in tour copy");
  assert.match(allCopy, /PDF, PowerPoint or Excel/);
  assert.match(allCopy, /40 assistant, 12 document and 8 transcript/);
  // Every spotlight target must exist in the shell/launcher source.
  const shell = readFileSync("src/components/app-shell.tsx", "utf8");
  const launcher = readFileSync("src/components/eddy-launcher.tsx", "utf8");
  for (const step of GUIDE_STEPS) {
    if (!step.target) continue;
    assert.ok(
      shell.includes(`"${step.target}"`) || launcher.includes(`"${step.target}"`),
      `spotlight target ${step.target} not rendered anywhere`,
    );
  }
});

test("guide: replay entry points and modal focus traps are wired", () => {
  const launcher = readFileSync("src/components/eddy-launcher.tsx", "utf8");
  assert.match(launcher, /Show me around/);
  assert.match(launcher, /SHOW_GUIDE_EVENT/);
  const help = readFileSync("src/app/help/page.tsx", "utf8");
  assert.match(help, /\/\?guide=1/);
  const settings = readFileSync("src/components/workspace-section.tsx", "utf8");
  assert.match(settings, /Eddy&rsquo;s tour/);
  for (const file of [
    "src/components/course-library.tsx",
    "src/components/document-markdown-panel.tsx",
    "src/components/eddy-guide.tsx",
  ]) {
    assert.match(readFileSync(file, "utf8"), /useFocusTrap/, `${file} must trap focus`);
  }
  const guide = readFileSync("src/components/eddy-guide.tsx", "utf8");
  const card = readFileSync("src/components/eddy-guide-card.tsx", "utf8");
  assert.match(guide, /EddyGuideCard/);
  assert.match(card, /aria-modal="true"/);
  assert.match(card, /role="progressbar"/);
  assert.match(card, /Skip tour/);
});

test("guide: migration 0028 teaches the allow-list, idempotency renumbered", () => {
  const sql = readFileSync("supabase/migrations/0028_guide_section.sql", "utf8");
  assert.match(sql, /'guideState'/);
  assert.match(sql, /security definer/);
  assert.match(sql, /mfa_satisfied/);
  assert.match(sql, /renumbered 0029/);
});

test("shell: no close X beside the Colosseum logo", () => {
  const shell = readFileSync("src/components/app-shell.tsx", "utf8");
  assert.doesNotMatch(shell, /mobile-close/);
  // Drawer still closes four other ways: toggle, scrim, Escape, link tap.
  assert.match(shell, /aria-label=\{menuOpen \? "Close navigation" : "Open navigation"\}/);
  assert.match(shell, /mobile-scrim/);
  assert.match(shell, /event\.key === "Escape"[\s\S]*setMenuOpen\(false\)/);
});

test("guide: every step has a visual scene, flashcards show flashcards", async () => {
  const { SECTION_GUIDES } = await import("./eddy-guide");
  const visual = readFileSync("src/components/eddy-guide-visual.tsx", "utf8");
  const scenes = new Set([...visual.matchAll(/case "([a-z-]+)":/g)].map((m) => m[1]));
  for (const id of ["welcome","overview","upload","flashcards","quizzes","assistant","courses","offline-sync","credits","ask-eddy","academic","planner","groups","settings","textbook"]) {
    assert.ok(scenes.has(id), `missing visual scene ${id}`);
  }
  for (const step of GUIDE_STEPS) assert.ok(scenes.has(step.visual ?? step.id), `main step ${step.id} has no visual`);
  assert.match(visual, /aria-hidden="true"/);
  assert.match(visual, /Again|Hard|Good|Easy/);
  const css = readFileSync("src/app/eddy-guide.css", "utf8");
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*gv-flip-inner/);
  for (const guide of Object.values(SECTION_GUIDES)) {
    assert.ok(guide.steps.length >= 3 && guide.steps.length <= 5, `${guide.id} steps`);
    for (const step of guide.steps) assert.ok(scenes.has(step.visual ?? step.id), `${guide.id}/${step.id} visual`);
  }
});

test("guide: contextual section guides, once per section, replayable", async () => {
  const lib = await import("./eddy-guide");
  for (const path of ["/flashcards","/quizzes","/academic","/textbook","/assistant","/courses","/planner","/groups","/settings"]) {
    assert.ok(lib.sectionGuideForPath(path), `missing section guide ${path}`);
  }
  assert.equal(lib.decideSectionGuide(undefined, "flashcards"), "offer");
  const seen = lib.guideStateWithSection(undefined, "flashcards", "dismissed", new Date("2027-01-01T00:00:00.000Z"));
  assert.equal(lib.decideSectionGuide(seen, "flashcards"), "none");
  assert.equal(lib.decideSectionGuide(seen, "quizzes"), "offer");
  // Main-tour persistence must not wipe section state, and vice versa.
  const main = lib.guideStateFor("completed", new Date(), seen);
  assert.equal(lib.decideSectionGuide(main, "flashcards"), "none");
  const parsed = lib.parseGuideState(JSON.parse(JSON.stringify(seen)));
  assert.deepEqual(parsed?.sections?.flashcards.status, "dismissed");
  assert.equal(lib.parseGuideState({ status: "completed", version: 2, updatedAt: "x", sections: { "bad key!": { status: "completed", version: 1, updatedAt: "x" } } })?.sections, undefined);
  const component = readFileSync("src/components/eddy-guide.tsx", "utf8");
  assert.match(component, /eddy-guide-replay/);
  assert.match(component, /Eddy guide for/);
  // Academic guide teaches the actual GPA workflow.
  const academic = lib.SECTION_GUIDES["/academic"].steps.map((s) => `${s.title} ${s.body}`).join(" ");
  assert.match(academic, /credits and grade/);
  assert.match(academic, /CGPA/);
  assert.match(academic, /FGPA weighted 1:1:2:2/);
});

test("guide stage2: truthful copy, section-first keeps main tour, replay/a11y pins", async () => {
  const lib = await import("./eddy-guide");
  const all = [...lib.GUIDE_STEPS, ...Object.values(lib.SECTION_GUIDES).flatMap(g=>g.steps)].map(s=>`${s.title} ${s.body}`).join(" ");
  assert.doesNotMatch(all, /photo[^.]*into (a deck|flashcards)/i);
  assert.match(all, /Photos go in the assistant/);
  assert.doesNotMatch(all, /Every page shows what is left/);
  for (const place of ["Groups","Academic","Planner","Resources","Settings"]) assert.match(all, new RegExp(place));
  const sectionFirst = lib.guideStateWithSection(undefined, "flashcards", "offered");
  assert.equal(sectionFirst.version, 0);
  assert.equal(lib.decideGuidePresentation(sectionFirst, true), "offer");
  assert.equal(lib.decideGuidePresentation(sectionFirst, false), "tour");
  const comp = readFileSync("src/components/eddy-guide.tsx","utf8");
  assert.match(comp, /\[openTour, pathname\]/);
  assert.match(comp, /inViewport/);
  assert.match(comp, /prefers-reduced-motion/);
  assert.match(comp, /role="region" aria-label="Eddy guide offer"/);
  assert.match(comp, /Dismiss Eddy guide offer/);
  assert.doesNotMatch(comp, /role="status">\s*<EddyOrb/);
  const css = readFileSync("src/app/eddy-guide.css","utf8");
  assert.match(css, /eddy-guide-replay \{[^}]*z-index: 25/);
  assert.match(css, /eddy-guide-close \{[^}]*min-height: 44px/);
  const visual = readFileSync("src/components/eddy-guide-visual.tsx","utf8");
  assert.match(visual, /Example · Estimated CGPA/);
  assert.match(visual, /example invite code/);
  assert.match(visual, /Photo → assistant/);
  const panel = readFileSync("src/components/agent-panel.tsx","utf8");
  assert.match(panel, /useId/);
  assert.doesNotMatch(panel, /id="agent-goal"/);
});
