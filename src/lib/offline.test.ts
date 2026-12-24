import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import manifest from "../app/manifest";
import {
  MAX_PINNED_DOCUMENT_BYTES,
  MAX_RECENT_DOCUMENTS,
  OFFLINE_DOCUMENT_BUDGET_BYTES,
  PRECACHE_PATHS,
  SHELL_ROUTES,
  classifyRequest,
  documentStoreErrorMessage,
  isShellRoute,
  offlineDocumentKey,
  planDocumentStore,
  shouldKeepLocalOwner,
  type OfflineDocumentMeta,
} from "./offline";

const ORIGIN = "https://colosseum-mrle.onrender.com";
const decide = (url: string, method = "GET") => classifyRequest({ url, method, origin: ORIGIN });

test("private API, auth, credits and signed URLs are never cached", () => {
  for (const url of [
    "/api/ai-credits?feature=textbook_pdf",
    "/api/study-set",
    "/api/assistant",
    "/api/textbook",
    "/api/academic-records",
    "/api/ping",
    "/auth/callback?code=secret",
    "/login",
    "/login?next=/flashcards",
    "/mfa",
    "/admin",
    "/settings",
    "/courses?token=abc123",
    "https://xyz.supabase.co/storage/v1/object/sign/colosseum-textbooks/u/a.pdf?token=eyJ",
    "https://xyz.supabase.co/auth/v1/user",
    "https://xyz.supabase.co/rest/v1/group_members?select=*",
  ]) {
    assert.equal(decide(url), "never", url);
  }
  assert.equal(decide("/flashcards", "POST"), "never");
  assert.equal(decide("/_next/static/chunks/a.js", "POST"), "never");
});

test("only generic study-route shells and static assets are cacheable", () => {
  for (const route of SHELL_ROUTES) {
    assert.equal(decide(route), "shell", route);
    assert.equal(decide(`${route}?course=Databases`), "shell", route);
    assert.equal(decide(`${route}?_rsc=abc`), "shell", route);
  }
  // Server-rendered private pages and public marketing are not shell-cached.
  for (const url of ["/", "/welcome", "/help", "/terms", "/privacy", "/groups/123", "/unknown"]) {
    assert.equal(decide(url), "network-only", url);
  }
  assert.equal(decide("/_next/static/chunks/main-abc.js"), "static");
  assert.equal(decide("/offline.html"), "static");
  assert.equal(decide("/manifest.webmanifest"), "static");
  assert.equal(decide("/icons/512"), "static");
  assert.equal(decide("/_next/image?url=%2Fcolosseum-mark.png&w=64&q=75"), "static");
  assert.equal(decide("/_next/image?url=https%3A%2F%2Fxyz.supabase.co%2Fprivate.png&w=64"), "never");
  assert.equal(isShellRoute("/"), false);
  assert.equal(isShellRoute("/admin"), false);
});

test("service worker mirrors the tested policy", () => {
  const sw = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
  for (const route of SHELL_ROUTES) assert.ok(sw.includes(`"${route}"`), `sw missing ${route}`);
  for (const path of PRECACHE_PATHS) assert.ok(sw.includes(`"${path}"`), `sw missing precache ${path}`);
  for (const marker of [
    'pathname.startsWith("/api/")',
    'pathname.startsWith("/auth/")',
    'pathname === "/login"',
    'pathname === "/mfa"',
    "skipWaiting",
    "clients.claim",
    '"/offline.html"',
    "WARM_SHELL",
    "response.redirected",
  ]) {
    assert.ok(sw.includes(marker), `sw missing ${marker}`);
  }
  // The worker must not cache cross-origin (Supabase/signed URL) traffic.
  assert.ok(sw.includes("url.origin !== self.location.origin"));
});

test("offline never clears the local owner; sign-out always does", () => {
  assert.equal(shouldKeepLocalOwner({ online: false, hasSession: false, explicitSignOut: false }), true);
  assert.equal(shouldKeepLocalOwner({ online: true, hasSession: false, explicitSignOut: false }), false);
  assert.equal(shouldKeepLocalOwner({ online: false, hasSession: false, explicitSignOut: true }), false);
  assert.equal(shouldKeepLocalOwner({ online: true, hasSession: true, explicitSignOut: false }), true);
});

function doc(partial: Partial<OfflineDocumentMeta> & { path: string }): OfflineDocumentMeta {
  const userId = partial.userId ?? "user-a";
  return {
    key: offlineDocumentKey(userId, partial.path),
    userId,
    displayName: partial.path.split("/").pop() ?? "doc.pdf",
    course: "Databases",
    size: 10 * 1024 * 1024,
    pinned: false,
    lastOpenedAt: 0,
    ...partial,
  };
}

test("document keys are per-account", () => {
  assert.equal(offlineDocumentKey("user-a", "user-a/x.pdf"), "user-a:user-a/x.pdf");
  assert.notEqual(offlineDocumentKey("user-a", "x.pdf"), offlineDocumentKey("user-b", "x.pdf"));
});

test("eviction drops oldest unpinned first and never drops pinned silently", () => {
  const MB = 1024 * 1024;
  const pinned = doc({ path: "user-a/pinned.pdf", pinned: true, size: 150 * MB, lastOpenedAt: 1 });
  const recentOld = doc({ path: "user-a/old.pdf", size: 40 * MB, lastOpenedAt: 2 });
  const recentNew = doc({ path: "user-a/new.pdf", size: 40 * MB, lastOpenedAt: 3 });
  const incoming = doc({ path: "user-a/incoming.pdf", pinned: true, size: 40 * MB, lastOpenedAt: 4 });
  const plan = planDocumentStore([pinned, recentOld, recentNew], incoming, OFFLINE_DOCUMENT_BUDGET_BYTES);
  assert.equal(plan.ok, true);
  if (plan.ok) {
    assert.deepEqual(plan.evictKeys, [recentOld.key, recentNew.key]);
    assert.ok(!plan.evictKeys.includes(pinned.key));
  }
  // Pinned alone fills the budget: honest failure, no silent pin drop.
  const full = planDocumentStore(
    [doc({ path: "user-a/big.pdf", pinned: true, size: 190 * MB })],
    doc({ path: "user-a/more.pdf", pinned: true, size: 40 * MB }),
    OFFLINE_DOCUMENT_BUDGET_BYTES,
  );
  assert.deepEqual(full, { ok: false, reason: "budget-pinned" });
  // Oversized single document is refused with its own reason.
  const huge = planDocumentStore([], doc({ path: "user-a/huge.pdf", size: MAX_PINNED_DOCUMENT_BYTES + 1 }));
  assert.deepEqual(huge, { ok: false, reason: "too-large" });
});

test("recent-copy cap keeps only the newest unpinned documents", () => {
  const existing = Array.from({ length: MAX_RECENT_DOCUMENTS }, (_, i) =>
    doc({ path: `user-a/r${i}.pdf`, size: 1024, lastOpenedAt: i + 1 }),
  );
  const incoming = doc({ path: "user-a/fresh.pdf", size: 1024, lastOpenedAt: 100 });
  const plan = planDocumentStore(existing, incoming);
  assert.equal(plan.ok, true);
  if (plan.ok) assert.deepEqual(plan.evictKeys, [existing[0].key]);
  // Re-storing the same document replaces it instead of evicting others.
  const replace = planDocumentStore(existing, doc({ path: "user-a/r0.pdf", size: 2048, lastOpenedAt: 100 }));
  assert.equal(replace.ok, true);
  if (replace.ok) assert.deepEqual(replace.evictKeys, []);
});

test("quota and budget errors are honest, specific copy", () => {
  assert.match(documentStoreErrorMessage("quota"), /quota/i);
  assert.match(documentStoreErrorMessage("budget-pinned"), /200 MB/);
  assert.match(documentStoreErrorMessage("too-large"), /50 MB/);
});

test("manifest is valid and installable-shaped", () => {
  const m = manifest();
  assert.equal(m.name, "Colosseum — Academic workspace");
  assert.equal(m.short_name, "Colosseum");
  assert.equal(m.start_url, "/");
  assert.equal(m.scope, "/");
  assert.equal(m.display, "standalone");
  assert.match(m.theme_color ?? "", /^#[0-9a-f]{6}$/i);
  assert.match(m.background_color ?? "", /^#[0-9a-f]{6}$/i);
  const icons = m.icons ?? [];
  const sizes = icons.map((icon) => icon.sizes);
  assert.ok(sizes.includes("192x192"), "192 icon required");
  assert.ok(sizes.includes("512x512"), "512 icon required");
  assert.ok(icons.some((icon) => icon.purpose === "maskable"), "maskable icon required");
  for (const icon of icons) {
    assert.ok(icon.src.startsWith("/"), `icon src must be same-origin: ${icon.src}`);
    assert.ok(icon.type, "icon type required");
  }
  for (const shortcut of m.shortcuts ?? []) {
    assert.ok(isShellRoute(shortcut.url), `shortcut must be an offline shell route: ${shortcut.url}`);
  }
});
