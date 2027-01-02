import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * Eddy UI guard: expressive orb states, motion pause + reduced-motion
 * stillness, >=44px tap targets, aria-live status, starter chips,
 * pluralised copy, and WCAG AA contrast for the exact token pairs
 * the Eddy surfaces use, in both themes.
 */

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
const css = read("src/app/agent.css");
const orb = read("src/components/eddy-orb.tsx");
const launcher = read("src/components/eddy-launcher.tsx");
const panel = read("src/components/agent-panel.tsx") +
  read("src/components/agent-approval-card.tsx");

test("orb has all seven Stage 4 faces and unique gradients", () => {
  for (const state of ["idle", "thinking", "working", "awaiting-approval",
    "completed", "failed", "needs-intervention"]) {
    assert.match(orb, new RegExp(`"${state}"`), `orb state ${state}`);
    assert.match(css, new RegExp(`\\.eddy-orb\\.is-${state}`), `css state ${state}`);
  }
  assert.match(orb, /useId/, "gradient ids must be unique per orb instance");
  // Only thinking/working animate as running; waiting and settled
  // states hold the orbit still.
  assert.match(css, /\.eddy-orb\.is-awaiting-approval \.eddy-orb-orbit,[\s\S]*?animation: none/);
  assert.match(css, /\.eddy-orb\.is-failed \.eddy-orb-body \{ animation: none/);
  assert.match(orb, /data-eddy-state=\{state\}/);
  assert.match(css, /eddy-breathe/);
  assert.match(css, /eddy-blink/);
  assert.match(css, /eddy-orbit/);
});

test("motion pauses when open/offscreen/hidden and is still for reduced motion", () => {
  assert.match(launcher, /IntersectionObserver/);
  assert.match(launcher, /visibilitychange/);
  assert.match(launcher, /paused=\{orbPaused\}/);
  assert.match(css, /\.eddy-orb\.is-paused[^{]*\{[^}]*animation-play-state: paused/);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*\.eddy-orb-body[\s\S]*animation: none !important/);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*\.agent-skeleton span/);
});

test("launcher and drawer are keyboard-safe and 44px+", () => {
  assert.match(css, /\.eddy-launch \{[^}]*min-height: 44px/);
  assert.match(css, /\.eddy-drawer-close \{[^}]*width: 44px; height: 44px/);
  assert.match(launcher, /aria-haspopup="dialog"/);
  assert.match(launcher, /aria-expanded=\{open\}/);
  assert.match(launcher, /textarea:not\(\[disabled\]\)/, "focus trap must include the composer");
  assert.match(launcher, /buttonRef\.current\?\.focus\(\)/, "focus returns to the launcher");
  assert.match(launcher, /role="status"/, "drawer header announces Eddy status");
});

test("panel: chips, composer, timeline, citations, approval, learned, audit", () => {
  for (const copy of [
    "Exam prep", "My weakest topics", "Find in my materials",
    "How Eddy got there", "From your materials", "Awaiting your approval",
    "What Eddy wants to do", "Why Eddy is proposing it", "What it will change",
    "Exact cost", "If you decline", "nothing has run yet",
    "Your call needed", "What Eddy has learned", "audit log",
    "Let Eddy learn my patterns",
  ]) {
    assert.ok(panel.includes(copy), `panel copy: ${copy}`);
  }
  assert.match(panel, /aria-live="polite"/);
  // One derived state drives panel, orb and launcher header.
  assert.match(panel, /deriveEddyState\(/);
  assert.match(panel, /agent-state-pill is-\$\{eddyState\}/);
  assert.match(launcher, /EDDY_STATE_COPY\[eddyState\]\.header/);
  assert.doesNotMatch(launcher, /state === "done" \? "idle"/,
    "closing the drawer must not reset the state the panel shows");
  assert.match(panel, /agent-composer-input/);
  assert.match(panel, /countLabel\(/, "counts must be pluralised");
  assert.ok(!panel.replace(/\/\*[\s\S]*?\*\//g, "").includes("**"), "no raw markdown asterisks in Eddy copy");
  for (const cls of ["agent-chip", "agent-send", "agent-feedback button", "agent-learned-toggle"]) {
    const rule = new RegExp(`\\.${cls.replace(" ", "\\s+")}[^{]*\\{[^}]*?(min-height: 4[48]px|width: 44px; height: 44px)`);
    assert.match(css, rule, `${cls} tap target >= 44px`);
  }
});

/* Contrast: resolve tokens exactly as the cascade does. */
const CSS_ORDER = [
  "globals.css", "sections.css", "welcome.css", "group-chat.css", "admin.css",
  "academic-intelligence.css", "privacy.css", "design.css", "modern.css",
  "offline.css", "mobile-responsive.css",
];
function tokens() {
  const light = new Map<string, string>();
  const darkOverrides = new Map<string, string>();
  for (const file of CSS_ORDER) {
    const text = read(join("src/app", file)).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = match[1].trim().split("\n").pop()?.trim() ?? "";
      const target = selector === ":root" ? light
        : selector === ':root[data-theme="dark"]' ? darkOverrides : null;
      if (!target) continue;
      for (const decl of match[2].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
        target.set(decl[1], decl[2].trim());
      }
    }
  }
  const dark = new Map(light);
  for (const [k, v] of darkOverrides) dark.set(k, v);
  return { light, dark };
}
function luminance(hex: string): number {
  const raw = hex.replace("#", "");
  const full = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw;
  assert.match(full, /^[0-9a-fA-F]{6}$/, `expected hex, got ${hex}`);
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(full.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(map: Map<string, string>, fg: string, bg: string): number {
  const resolve = (name: string): string => {
    let value = map.get(name);
    assert.ok(value, `token ${name} defined`);
    for (let depth = 0; depth < 5; depth += 1) {
      const alias = value.match(/^var\((--[\w-]+)\)$/);
      if (!alias) break;
      value = map.get(alias[1]);
      assert.ok(value, `token ${name} alias resolves`);
    }
    return value;
  };
  const a = luminance(resolve(fg));
  const b = luminance(resolve(bg));
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test("Eddy token pairs are WCAG AA in both themes", () => {
  const { light, dark } = tokens();
  const pairs: [string, string][] = [
    ["--ink", "--panel"], ["--ink", "--surface-subtle"], ["--ink", "--green-soft"],
    ["--ink", "--gold-soft"], ["--ink", "--danger-soft"],
    ["--ink-secondary", "--panel"], ["--ink-secondary", "--surface-subtle"],
    ["--muted", "--panel"], ["--muted", "--surface-subtle"], ["--muted", "--green-soft"],
    ["--green", "--panel"], ["--green", "--green-soft"], ["--green", "--surface-subtle"],
    ["--gold", "--gold-soft"], ["--gold", "--panel"],
    ["--danger", "--danger-soft"], ["--danger", "--panel"],
    ["--on-accent", "--green"],
  ];
  for (const [theme, map] of [["light", light], ["dark", dark]] as const) {
    for (const [fg, bg] of pairs) {
      const value = ratio(map, fg, bg);
      assert.ok(value >= 4.5, `${theme}: ${fg} on ${bg} is ${value.toFixed(2)}:1 (< 4.5)`);
      console.log(`contrast ${theme} ${fg} on ${bg}: ${value.toFixed(2)}:1`);
    }
  }
});
