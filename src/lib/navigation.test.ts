import assert from "node:assert/strict";
import test from "node:test";
import { navigation } from "./navigation";
import { isPrivatePath } from "./site";

test("Textbook is a first-class workspace nav entry", () => {
  const textbook = navigation.find((item) => item.href === "/textbook");
  assert.ok(textbook, "Textbook nav entry exists");
  assert.equal(textbook.label, "Textbook");
  assert.equal(textbook.section, "workspace");
  assert.equal(isPrivatePath("/textbook"), true);
});

test("nav hrefs are unique and all private workspace routes resolve", () => {
  const hrefs = navigation.map((item) => item.href);
  assert.equal(new Set(hrefs).size, hrefs.length);
  for (const href of hrefs) assert.equal(isPrivatePath(href), true, href);
});
