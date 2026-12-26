import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * Responsive guard (2026-12-26): the mobile pass fixed measured defects
 * (login card clipped to a fixed ~367px on 320-360px phones, homepage
 * body overflow at every width, 14px auth inputs zooming iOS, sub-44px
 * tap targets). These assertions pin the CSS contracts behind those
 * fixes so a later design layer cannot silently undo them.
 */

const read = (...parts: string[]) => readFileSync(join(process.cwd(), ...parts), "utf8");
const layout = read("src/app/layout.tsx");
const responsive = read("src/app/mobile-responsive.css");
const sw = read("public/sw.js");
const offline = read("src/lib/offline.ts");

test("responsive layer is imported last so its media queries win", () => {
  const imports = [...layout.matchAll(/import "\.\/([\w-]+)\.css";/g)].map((m) => m[1]);
  assert.equal(imports[imports.length - 1], "mobile-responsive", `css order: ${imports.join(", ")}`);
});

test("viewport uses the full screen with safe-area pay-back", () => {
  assert.match(layout, /viewportFit: "cover"/);
  assert.match(responsive, /env\(safe-area-inset-bottom\)/);
  assert.match(responsive, /env\(safe-area-inset-top\)/);
  assert.match(responsive, /env\(safe-area-inset-left\)/);
  assert.match(responsive, /env\(safe-area-inset-right\)/);
});

test("auth layout can shrink below content width on small phones", () => {
  // A plain `1fr` column clipped the login card at 320-360px.
  assert.match(responsive, /\.auth-layout \{\s*grid-template-columns: minmax\(0, 1fr\);/);
});

test("homepage hero backdrop cannot overflow the page", () => {
  assert.match(responsive, /\.welcome-hero::before \{\s*inset: -40px 0 auto;/);
  assert.doesNotMatch(responsive.replace(/\/\*[\s\S]*?\*\//g, ""), /-10vw/);
});

test("form controls are 16px on touch widths (no iOS focus zoom)", () => {
  const block = responsive.slice(responsive.indexOf("@media (max-width: 820px)"));
  for (const selector of [
    ".auth-card-premium .auth-input-wrap input",
    ".mfa-challenge-form input",
    ".assistant-composer textarea",
    ".programme-select-field select",
    ".topbar-search input",
    ".workflow-field input",
  ]) {
    assert.ok(block.includes(selector), `${selector} must be in the 16px rule`);
  }
  assert.match(block, /font-size: 16px;/);
});

test("primary tap targets are at least 44px on phones", () => {
  for (const pattern of [
    /\.mobile-nav-trigger \{[^}]*width: 44px;[^}]*height: 44px;/g,
    /\.nav-item \{[^}]*min-height: 48px;/g,
    /\.password-visibility \{[^}]*width: 44px;[^}]*height: 44px;/g,
    /\.button \{\s*min-height: 44px;/,
    /\.assistant-send \{[^}]*width: 44px;[^}]*height: 44px;/g,
  ]) {
    assert.match(responsive, pattern);
  }
});

test("heading action buttons wrap instead of overflowing", () => {
  assert.match(responsive, /\.section-heading-actions > \.button/);
  assert.match(responsive, /white-space: normal;/);
});

test("no fixed pixel width above 320px is forced on small screens", () => {
  const smallBlocks = responsive.slice(responsive.indexOf("Responsive excellence pass"));
  for (const match of smallBlocks.matchAll(/(?:^|[;{]\s*)(?:min-)?width:\s*(\d+)px/g)) {
    assert.ok(Number(match[1]) <= 320, `fixed width ${match[1]}px exceeds a 320px phone`);
  }
});

test("reduced motion stills the landing and shell animation", () => {
  assert.match(responsive, /@media \(prefers-reduced-motion: reduce\) \{[^}]*\.welcome-preview-window/g);
});

test("service worker cache version matches the offline module", () => {
  const swVersion = sw.match(/const VERSION = "(v\d+)"/)?.[1];
  const libVersion = offline.match(/OFFLINE_CACHE_VERSION = "(v\d+)"/)?.[1];
  assert.ok(swVersion && libVersion);
  assert.equal(swVersion, libVersion);
  // Bumped past v1 for the responsive CSS so offline shells refresh.
  assert.notEqual(swVersion, "v1");
});
