import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const motion = readFileSync(join(process.cwd(), "src/app/motion.css"), "utf8");
const layout = readFileSync(join(process.cwd(), "src/app/layout.tsx"), "utf8");

test("motion layer: one token scale, imported before responsive layer", () => {
  for (const token of ["--motion-press: 120ms", "--motion-close: 150ms",
    "--motion-open: 250ms", "--motion-stagger: 40ms"]) {
    assert.ok(motion.includes(token), `missing ${token}`);
  }
  assert.ok(layout.indexOf('"./motion.css"') < layout.indexOf('"./mobile-responsive.css"'));
});

test("motion layer: press feedback, capped stagger, hover only fine pointer", () => {
  assert.match(motion, /:active \{[^}]*scale\(0\.97\)/);
  assert.match(motion, /nth-child\(n \+ 5\)/);
  assert.match(motion, /@media \(hover: hover\) and \(pointer: fine\)/);
  assert.doesNotMatch(motion, /animation:[^;]*infinite/);
});

test("motion layer: reduced motion removes travel, focus stays instant", () => {
  const reduced = motion.slice(motion.indexOf("prefers-reduced-motion: reduce"));
  assert.match(reduced, /animation: none/);
  assert.match(reduced, /transition: none/);
  assert.match(reduced, /transform: none/);
  assert.match(motion, /:focus-visible \{\s*outline: 3px/);
});
