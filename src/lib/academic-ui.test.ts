import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * UI Stage 3 — Academic Intelligence contracts (human-centred brief,
 * Priority Three): summary first, provenance on every number, honest
 * projections, charts never colour-alone, no shame/guilt copy.
 */
const read = (...parts: string[]) => readFileSync(join(process.cwd(), ...parts), "utf8");
const component = read("src/components/academic-intelligence.tsx");
const css = read("src/app/academic-intelligence.css");
const motion = read("src/app/motion.css");

test("every number carries provenance: recorded, entered, calculated, projected", () => {
  for (const label of [
    "Recorded in Colosseum", "Entered by you", "Calculated",
    "Projected — hypothetical",
  ]) assert.ok(component.includes(label), `missing provenance label ${label}`);
  assert.match(component, /What “recorded”, “entered”, “calculated” and “projected” mean/);
  assert.match(component, /Your school has not verified/);
});

test("summary first: hero CGPA + target + one primary action, detail on demand", () => {
  assert.match(component, /ai-summary-hero/);
  assert.match(component, /Calculated CGPA/);
  assert.match(component, /Test a what-if/);
  // Course/classification detail and course chart live behind <details>.
  assert.match(component, /<details className="ai-breakdown ai-detail"><summary>Course and classification detail/);
  assert.match(component, /<details className="ai-breakdown ai-detail ai-course-detail"><summary>Course-level comparison/);
  assert.match(component, /Read this chart as a table/);
});

test("projections are honest: hypothetical, never guaranteed or official", () => {
  assert.match(component, /not a promise, guarantee or official outcome/);
  assert.match(component, /Hypothetical, not guaranteed/);
  assert.match(component, /Nothing here is an official university result/);
  assert.doesNotMatch(component, /guaranteed (?:CGPA|outcome|result)/i);
  assert.doesNotMatch(component, /official CGPA/i);
});

test("no shame, guilt or fake urgency in academic copy or colour", () => {
  assert.doesNotMatch(component, /Needs attention|> Declining<|high priority|falling behind|hurry|streak/i);
  assert.match(component, /Lower than last term/);
  assert.match(component, /Start here/);
  assert.doesNotMatch(css, /\.ai-declining\{color:var\(--danger\)\}/);
  assert.doesNotMatch(css, /\.priority-high\{color:var\(--danger\)\}/);
  assert.doesNotMatch(css, /is-unlikely\{[^}]*--danger/);
});

test("charts are readable without colour: legend, dash, labels, tables", () => {
  assert.match(component, /ai-chart-legend/);
  assert.match(component, /solid line, each term on its own/);
  assert.match(component, /dashed line, every counted credit/);
  assert.match(component, /strokeDasharray="7 5"/);
  assert.match(component, /<LabelList dataKey="points"/);
  assert.match(component, /Term GPA \(calculated\)/);
  assert.match(component, /Grade points by course/);
  assert.match(component, /role="img" aria-label=\{`Line chart/);
  assert.match(component, /role="img" aria-label=\{`Bar chart/);
});

test("scale bar labels current value and target marker in words", () => {
  assert.match(component, /ai-scale-target/);
  assert.match(component, /Calculated CGPA \{report\.cgpa\.toFixed\(2\)\}/);
  assert.match(component, /◆ target/);
});

test("tabs are a real tablist: aria-controls, roving tabindex, arrow keys", () => {
  assert.match(component, /aria-controls=\{panelId\(item\)\}/);
  assert.match(component, /tabIndex=\{tab === item \? 0 : -1\}/);
  assert.match(component, /ArrowRight/);
  assert.match(component, /aria-labelledby=\{tabId\("Overview"\)\}/);
});

test("identity and targets: Inter/Fraunces tokens, no Montserrat, 44px mobile", () => {
  assert.doesNotMatch(css, /Montserrat/);
  assert.match(css, /font-family:var\(--font-display,Georgia,serif\)/);
  assert.match(css, /\.ai-tabs button\{[^}]*min-height:44px/);
  const mobile = css.slice(css.lastIndexOf("@media(max-width:760px)"));
  assert.match(mobile, /\.ai-icon-button,\.ai-alert button\{width:44px;height:44px\}/);
  assert.match(mobile, /\.ai-scenario-row input[^{]*\{min-height:44px\}/);
});

test("motion uses shared tokens and reduced-motion stills it", () => {
  assert.match(motion, /\.ai-detail\[open\] > div[^{]*\{ animation: colosseum-rise var\(--motion-open\)/);
  assert.match(motion, /\.ai-scale-fill \{ transition: width 600ms var\(--motion-ease\); \}/);
  // The Academic block specifically — later stages append their
  // own reduced-motion blocks after it in motion.css.
  const aiAt = motion.indexOf("Academic Intelligence (UI Stage 3)");
  const reduced = motion.slice(motion.indexOf("prefers-reduced-motion: reduce", aiAt));
  assert.match(reduced, /\.ai-summary-hero \{ animation: none; \}/);
  assert.match(reduced, /\.ai-tabs button, \.ai-scale-fill \{ transition: none; \}/);
  assert.doesNotMatch(motion, /transition: all/);
});
