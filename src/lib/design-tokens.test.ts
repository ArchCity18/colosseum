import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * Design-token + public-theme guard (UI audit 2026-12-30).
 * Pins the token scale, the public light theme, the mobile wordmark,
 * 44px public hit areas, and budgets that stop CSS sprawl returning:
 * dead stylesheets stay deleted, !important and raw radius literals
 * only shrink from here.
 */

const read = (...parts: string[]) => readFileSync(join(process.cwd(), ...parts), "utf8");
const cssFiles = readdirSync(join(process.cwd(), "src/app")).filter((name) => name.endsWith(".css"));
const allCss = cssFiles.map((name) => read("src/app", name)).join("\n");

test("token scale is defined once in globals.css", () => {
  const globals = read("src/app/globals.css");
  for (const token of [
    "--radius-xs: 6px", "--radius-sm: 9px", "--radius-md: 12px",
    "--radius-lg: 16px", "--radius-xl: 18px", "--radius-2xl: 22px",
    "--radius-pill: 999px",
    "--space-1: 4px", "--space-4: 16px", "--space-8: 40px",
    "--text-xs: 12px", "--text-sm: 13px", "--text-md: 14px",
    "--text-base: 15px", "--text-lg: 16px", "--text-xl: 18px",
    "--shadow-sm:", "--shadow-md:", "--shadow-lg:",
  ]) {
    assert.ok(globals.includes(token), `globals.css must define ${token}`);
  }
  // No other file redefines the radius scale (the old design/modern drift).
  for (const name of cssFiles) {
    if (name === "globals.css") continue;
    assert.doesNotMatch(read("src/app", name), /--radius-(xs|sm|md|lg|xl|2xl|pill):/,
      `${name} redefines a radius token`);
  }
});

test("dead stylesheets stay deleted and every CSS file is imported", () => {
  assert.equal(existsSync(join(process.cwd(), "src/app/ui-refinement.css")), false);
  assert.equal(existsSync(join(process.cwd(), "src/app/brand.css")), false);
  const layout = read("src/app/layout.tsx");
  for (const name of cssFiles) {
    assert.ok(layout.includes(`"./${name}"`), `${name} is not imported by layout.tsx`);
  }
});

test("sprawl budgets: !important and raw radius literals only shrink", () => {
  const important = (allCss.match(/!important/g) ?? []).length;
  assert.ok(important <= 14, `${important} !important declarations (budget 14, was 28)`);
  const rawRadius = (allCss.match(/border-radius:\s*[0-9.]+px(?=\s*[;}])/g) ?? []).length;
  assert.ok(rawRadius <= 130, `${rawRadius} raw single-value radius literals (budget 130, was 342)`);
});

test("theme resolves before first paint: saved choice, else system", () => {
  const layout = read("src/app/layout.tsx");
  assert.match(layout, /localStorage\.getItem\('colosseum\.theme'\)/);
  assert.match(layout, /prefers-color-scheme: dark/);
  assert.match(layout, /document\.documentElement\.dataset\.theme/);
  const shell = read("src/components/app-shell.tsx");
  assert.match(shell, /matchMedia\("\(prefers-color-scheme: dark\)"\)/);
  assert.match(shell, /addEventListener\("change", onSystemTheme\)/);
});

test("public pages have a light theme, not an always-dark canvas", () => {
  const welcome = read("src/app/welcome.css");
  assert.match(welcome, /:root:not\(\[data-theme="dark"\]\) \.welcome-page \{/);
  assert.match(welcome, /color-scheme: light;/);
  const design = read("src/app/design.css");
  assert.match(design, /:root:not\(\[data-theme="dark"\]\) \.auth-page-premium/);
  assert.match(design, /:root:not\(\[data-theme="dark"\]\) \.mfa-page/);
  // Help/terms/privacy are token-driven already; pin that they stay so.
  const privacy = read("src/app/privacy.css");
  assert.match(privacy, /\.privacy-page\{[^}]*background:var\(--bg\)/);
});

test("mobile header keeps the Colosseum wordmark with a shrunken CTA", () => {
  const responsive = read("src/app/mobile-responsive.css");
  assert.doesNotMatch(responsive, /\.welcome-brand-name \{\s*display: none;/);
  assert.match(responsive, /\.welcome-brand-name \{\s*display: inline;/);
  const welcome = read("src/app/welcome/page.tsx");
  assert.match(welcome, />Start free<\/Link>/);
  assert.match(welcome, /welcome-brand-name">Colosseum</);
});

test("hero subcopy stays short and honest about Eddy and documents", () => {
  const welcome = read("src/app/welcome/page.tsx");
  const lede = welcome.match(/welcome-lede">\s*([\s\S]*?)\s*<\/p>/)?.[1].replace(/\s+/g, " ") ?? "";
  const words = lede.split(" ").filter(Boolean).length;
  assert.ok(words <= 20, `hero lede is ${words} words (budget 20): ${lede}`);
  assert.match(lede, /Eddy/);
  assert.match(lede, /PDF/);
  assert.match(lede, /approve/);
});

test("public hit areas are at least 44px", () => {
  const welcome = read("src/app/welcome.css");
  assert.match(welcome, /\.welcome-nav-links a,\n\.welcome-nav-link \{[^}]*min-height: 44px;/);
  assert.match(welcome, /\.welcome-footer a \{[^}]*min-height: 44px;/);
  const design = read("src/app/design.css");
  assert.match(design, /\.auth-card-premium \.auth-input-wrap input \{ height: 44px; \}/);
  assert.match(design, /\.auth-mode-switch button \{[^}]*min-height: 44px;/);
  const privacy = read("src/app/privacy.css");
  assert.match(privacy, /\.privacy-content section a,\.privacy-lede a\{[^}]*padding:12px 2px/);
});

test("login story mentions Eddy; loading shell is branded and themed", () => {
  const login = read("src/app/login/login-form.tsx");
  assert.match(login, /Eddy helps you prepare/);
  const loading = read("src/app/loading.tsx");
  assert.match(loading, /app-loading-skeleton/);
  assert.match(loading, /Colosseum/);
  const design = read("src/app/design.css");
  assert.match(design, /\.app-loading \{[^}]*background: var\(--bg\);/);
});

const motionCss = readFileSync(join(process.cwd(), "src/app/motion.css"), "utf8");
const layout = readFileSync(join(process.cwd(), "src/app/layout.tsx"), "utf8");

test("motion layer: one token scale, imported before responsive layer", () => {
  for (const token of ["--motion-press: 120ms", "--motion-close: 150ms",
    "--motion-open: 250ms", "--motion-stagger: 40ms"]) {
    assert.ok(motionCss.includes(token), `missing ${token}`);
  }
  assert.ok(layout.indexOf('"./motion.css"') < layout.indexOf('"./mobile-responsive.css"'));
});

test("motion layer: press feedback, capped stagger, hover only fine pointer", () => {
  assert.match(motionCss, /:active \{[^}]*scale\(0\.97\)/);
  assert.match(motionCss, /nth-child\(n \+ 5\)/);
  assert.match(motionCss, /@media \(hover: hover\) and \(pointer: fine\)/);
  assert.doesNotMatch(motionCss, /animation:[^;]*infinite/);
});

test("motion layer: reduced motion removes travel, focus stays instant", () => {
  const reduced = motionCss.slice(motionCss.indexOf("prefers-reduced-motion: reduce"));
  assert.match(reduced, /animation: none/);
  assert.match(reduced, /transition: none/);
  assert.match(reduced, /transform: none/);
  assert.match(motionCss, /:focus-visible \{\s*outline: 3px/);
});

test("UI Stage 6: one canonical focus/disabled/invalid definition", () => {
  const motion = read("src/app/motion.css");
  assert.match(motion, /Shared components \(UI Stage 6\)/);
  assert.match(motion, /\[aria-invalid="true"\]/);
  assert.match(motion, /\[aria-busy="true"\] \{ cursor: progress; \}/);
  // Generic focus ring defined once (motion.css), not per layer.
  const generic = allCss.match(/(^|\n):focus-visible\s*[,{]/g) ?? [];
  assert.equal(generic.length, 1, `generic :focus-visible defined ${generic.length} times`);
  assert.doesNotMatch(allCss, /outline: 2px solid var\(--gold\)/);
  // One disabled opacity across shared controls.
  assert.doesNotMatch(allCss, /opacity: 0\.72/);
  assert.match(motion, /button:disabled[\s\S]*?opacity: 0\.65/);
});

test("UI Stage 6: 44px stragglers, touch hover, finite skeleton", () => {
  const motion = read("src/app/motion.css");
  for (const sel of [".ai-tabs button", ".council-member-tabs button", ".confidence-picker button"]) {
    assert.ok(motion.includes(sel), `44px rule missing ${sel}`);
  }
  assert.match(motion, /min-height: 44px/);
  assert.match(motion, /@media \(hover: none\)/);
  const design = read("src/app/design.css");
  assert.doesNotMatch(design, /app-loading-shimmer[^;]*infinite/);
  // CI handover pins the Node the gates are proven on; engines floor honest.
  assert.match(read("docs/ci/ci.yml"), /node-version: 24/);
  assert.match(read("package.json"), /"node": ">=20\.19\.0"/);
});

test("button borders: one width/colour system, danger reads danger", () => {
  const globals = read("src/app/globals.css");
  const motion = read("src/app/motion.css");
  assert.match(globals, /--btn-border-width: 1px/);
  assert.match(globals, /--btn-border: #7d8f80/);
  assert.match(globals, /--btn-border: #64766a/);
  assert.match(motion, /Button borders \(UI Stage 6 follow-up/);
  assert.match(motion, /\.button\.danger-button \{[\s\S]*?color: var\(--danger\)/);
  assert.match(motion, /\.ai-tabs button\.is-active \{[\s\S]*?border-color: var\(--btn-border\)/);
  // Council chips no longer carry their own 1.5px border weight.
  const study = read("src/app/study-ui.css");
  assert.doesNotMatch(study, /\.council-chip \{[^}]*1\.5px/);
});
