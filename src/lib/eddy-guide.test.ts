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
  assert.equal(parseGuideState({ status: "completed", version: 0, updatedAt: "x" }), undefined);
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
  for (const id of ["welcome", "overview", "upload", "study-tools", "assistant", "courses", "offline-sync", "credits", "ask-eddy"]) {
    assert.ok(ids.includes(id), `missing step ${id}`);
  }
  assert.match(GUIDE_STEPS[0].title, /Hello, this is Eddy\. Welcome to Colosseum\./);
  const allCopy = GUIDE_STEPS.map((step) => `${step.title} ${step.body}`).join(" ");
  assert.doesNotMatch(allCopy, /\*\*|__|^#|```/m, "no raw markdown in tour copy");
  assert.match(allCopy, /PDF, PowerPoint, Excel/);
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
  assert.match(guide, /aria-modal="true"/);
  assert.match(guide, /role="progressbar"/);
  assert.match(guide, /Skip tour/);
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
