import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * Visibility guard (2026-12-22): parse the design tokens exactly as the
 * cascade resolves them (layout.tsx import order; :root[data-theme="dark"]
 * beats :root) and assert WCAG AA contrast for every text/background pair
 * the UI relies on, in both themes. Also guards against the regression
 * that made dark mode unreadable: hardcoded cream backgrounds / dark text
 * in feature CSS, and undefined alias tokens falling back to cream.
 */

const CSS_ORDER = [
  "globals.css", "sections.css", "welcome.css", "group-chat.css", "admin.css",
  "academic-intelligence.css", "privacy.css",
  "design.css", "modern.css", "offline.css", "mobile-responsive.css",
];

function readCss(name: string): string {
  return readFileSync(join(process.cwd(), "src/app", name), "utf8");
}

function tokens(): { light: Map<string, string>; dark: Map<string, string> } {
  const light = new Map<string, string>();
  const darkOverrides = new Map<string, string>();
  for (const file of CSS_ORDER) {
    const css = readCss(file).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = match[1].trim().split("\n").pop()?.trim() ?? "";
      const target =
        selector === ":root" ? light :
        selector === ':root[data-theme="dark"]' ? darkOverrides : null;
      if (!target) continue;
      for (const decl of match[2].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
        target.set(decl[1], decl[2].trim());
      }
    }
  }
  const dark = new Map(light);
  for (const [key, value] of darkOverrides) dark.set(key, value);
  return { light, dark };
}

function resolve(map: Map<string, string>, name: string): string {
  let value = map.get(name);
  assert.ok(value, `token ${name} must be defined`);
  for (let depth = 0; depth < 5; depth += 1) {
    const alias: RegExpMatchArray | null = value.match(/^var\((--[\w-]+)\)$/);
    if (!alias) break;
    value = map.get(alias[1]);
    assert.ok(value, `token ${name} aliases undefined ${alias[1]}`);
  }
  return value;
}

function luminance(hex: string): number {
  const raw = hex.replace("#", "");
  const full = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw;
  assert.match(full, /^[0-9a-fA-F]{6}$/, `expected hex colour, got ${hex}`);
  const channels = [0, 2, 4].map((i) => {
    const c = parseInt(full.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function ratio(map: Map<string, string>, fg: string, bg: string): number {
  const a = luminance(resolve(map, fg));
  const b = luminance(resolve(map, bg));
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const TEXT_TOKENS = ["--ink", "--ink-secondary", "--muted", "--green", "--gold", "--danger", "--success", "--warning"];
const SURFACE_TOKENS = ["--bg", "--panel", "--surface-subtle", "--green-soft", "--gold-soft", "--danger-soft"];

test("every text token is WCAG AA (>= 4.5:1) on every surface, both themes", () => {
  const { light, dark } = tokens();
  for (const [theme, map] of [["light", light], ["dark", dark]] as const) {
    for (const fg of TEXT_TOKENS) {
      for (const bg of SURFACE_TOKENS) {
        const value = ratio(map, fg, bg);
        assert.ok(value >= 4.5, `${theme}: ${fg} on ${bg} is ${value.toFixed(2)}:1 (< 4.5)`);
      }
    }
    // Text sitting on the accent itself (active chips, primary buttons).
    const onAccent = ratio(map, "--on-accent", "--green");
    assert.ok(onAccent >= 4.5, `${theme}: --on-accent on --green is ${onAccent.toFixed(2)}:1`);
    // Cards must be distinguishable from the page, borders from cards.
    assert.ok(ratio(map, "--panel", "--bg") >= 1.05, `${theme}: panel blends into page`);
    assert.ok(ratio(map, "--line", "--panel") >= 1.3, `${theme}: card border invisible`);
    assert.ok(ratio(map, "--line-strong", "--panel") >= 1.8, `${theme}: strong border invisible`);
    // Alias tokens feature CSS uses must resolve (no cream fallbacks).
    for (const alias of ["--surface", "--border", "--accent", "--text"]) {
      resolve(map, alias);
    }
  }
});

test("feature CSS has no hardcoded cream surfaces or dark-on-dark text left", () => {
  const banned = [
    "#fffdf8", "#fffdf7", "#fbf6e7", "#f4f8f2", // cream surfaces (invisible in dark)
    "#252b28", "#2c3b30", "#35473a", "#344239", // hardcoded dark text
  ];
  for (const file of ["sections.css", "academic-intelligence.css"]) {
    const css = readCss(file).toLowerCase();
    for (const hex of banned) {
      assert.ok(!css.includes(hex), `${file} still hardcodes ${hex}; use a token`);
    }
  }
});
