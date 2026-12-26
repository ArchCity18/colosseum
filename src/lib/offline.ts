/**
 * Offline-mode policy, kept pure so it can be unit-tested without a browser.
 * public/sw.js mirrors these rules (a service worker cannot import TS);
 * offline.test.ts asserts the two stay in sync.
 *
 * Privacy rule that shapes everything here: the service worker only ever
 * caches (a) hashed static assets, (b) public brand assets, and (c) the
 * generic HTML/RSC shell of client-only study routes whose server output
 * contains no account data (all study data is read from this browser's
 * per-account local workspace after hydration). Private API responses,
 * auth/session traffic, credits, signed URLs and server-rendered private
 * pages (dashboard, admin) are never cached.
 */

export const OFFLINE_CACHE_VERSION = "v3";
export const SHELL_CACHE = `colosseum-shell-${OFFLINE_CACHE_VERSION}`;
export const STATIC_CACHE = `colosseum-static-${OFFLINE_CACHE_VERSION}`;

/**
 * Routes whose server HTML/RSC payload is a generic shell: each page is a
 * thin wrapper around a client component that reads the per-account local
 * workspace. Verified against src/app/<route>/page.tsx — none of these
 * fetch account data on the server. Dashboard ("/") and "/admin" DO render
 * account data server-side and are deliberately absent.
 */
export const SHELL_ROUTES = [
  "/flashcards",
  "/quizzes",
  "/textbook",
  "/courses",
  "/assistant",
  "/groups",
  "/planner",
  "/resources",
  "/academic",
] as const;

export const OFFLINE_FALLBACK_PATH = "/offline.html";

/** Public, non-personal assets safe to precache. */
export const PRECACHE_PATHS = [
  OFFLINE_FALLBACK_PATH,
  "/manifest.webmanifest",
  "/icon.svg",
  "/colosseum-logo.png",
  "/colosseum-mark.png",
] as const;

export type CacheDecision =
  | "never" // private / auth / API / signed URL / non-GET / cross-origin
  | "static" // hashed build assets + public brand files: cache-first
  | "shell" // generic study-route shell: network-first, cache fallback
  | "network-only"; // everything else: straight to network, no cache write

const SIGNED_URL_PARAMS = ["token", "signature", "x-amz-signature", "expires"];

export function isShellRoute(pathname: string): boolean {
  return (SHELL_ROUTES as readonly string[]).includes(pathname);
}

/**
 * Decide how the service worker treats one request. `origin` is the app
 * origin; anything cross-origin (Supabase REST/storage/auth, signed URLs)
 * is never cached. Query strings on shell routes are part of the cache key
 * only for RSC payloads; navigation documents are keyed by pathname so
 * ?course=… deep links still hit the cached shell offline.
 */
export function classifyRequest(input: {
  url: string;
  method?: string;
  mode?: string;
  origin: string;
}): CacheDecision {
  const method = (input.method ?? "GET").toUpperCase();
  if (method !== "GET") return "never";
  let url: URL;
  try {
    url = new URL(input.url, input.origin);
  } catch {
    return "never";
  }
  if (url.origin !== input.origin) return "never";
  const { pathname } = url;
  // Private and auth surfaces: never read from or write to any cache.
  if (
    pathname.startsWith("/api/") ||
    pathname.startsWith("/auth/") ||
    pathname === "/login" ||
    pathname === "/mfa" ||
    pathname === "/admin" ||
    pathname.startsWith("/admin/") ||
    pathname === "/settings" ||
    pathname.startsWith("/settings/")
  ) {
    return "never";
  }
  for (const param of SIGNED_URL_PARAMS) {
    if (url.searchParams.has(param)) return "never";
  }
  if (pathname.startsWith("/_next/static/")) return "static";
  // The image optimizer only ever serves the public brand marks in this
  // app; cache those two, nothing else through /_next/image.
  if (pathname === "/_next/image") {
    const inner = url.searchParams.get("url") ?? "";
    return inner === "/colosseum-logo.png" || inner === "/colosseum-mark.png" ? "static" : "never";
  }
  if ((PRECACHE_PATHS as readonly string[]).includes(pathname)) return "static";
  if (/^\/(icons?|favicon)/.test(pathname) || pathname === "/sw.js") return "static";
  if (isShellRoute(pathname)) return "shell";
  return "network-only";
}

/** Cache key for a shell document: pathname only (deep-link queries vary). */
export function shellCacheKey(pathname: string): string {
  return pathname;
}

/* ------------------------------------------------------------------ */
/* Offline documents (pinned / recently opened PDFs in IndexedDB)      */
/* ------------------------------------------------------------------ */

/** A single pinned PDF may be at most this large (library upload cap). */
export const MAX_PINNED_DOCUMENT_BYTES = 50 * 1024 * 1024;
/** Auto-caching a just-opened PDF only happens at or below this size. */
export const MAX_AUTO_CACHE_BYTES = 25 * 1024 * 1024;
/** Total offline-document budget on this device, all accounts combined. */
export const OFFLINE_DOCUMENT_BUDGET_BYTES = 200 * 1024 * 1024;
/** Recently-opened (unpinned) copies kept at most. */
export const MAX_RECENT_DOCUMENTS = 5;

export type OfflineDocumentMeta = {
  /** `${userId}:${storagePath}` — per-account keying. */
  key: string;
  userId: string;
  path: string;
  displayName: string;
  course: string;
  size: number;
  pinned: boolean;
  lastOpenedAt: number;
};

export function offlineDocumentKey(userId: string, path: string): string {
  return `${userId}:${path}`;
}

export type EvictionPlan =
  | { ok: true; evictKeys: string[] }
  | { ok: false; reason: "too-large" | "budget-pinned" };

/**
 * Plan storing `incoming` under the budget. Unpinned (recent) copies are
 * evicted oldest-first, then the recent-count cap is enforced; pinned
 * copies are never evicted silently — if pinned copies alone leave no
 * room, the plan fails honestly instead of dropping a student's pin.
 */
export function planDocumentStore(
  existing: OfflineDocumentMeta[],
  incoming: OfflineDocumentMeta,
  budgetBytes: number = OFFLINE_DOCUMENT_BUDGET_BYTES,
): EvictionPlan {
  if (incoming.size > MAX_PINNED_DOCUMENT_BYTES) return { ok: false, reason: "too-large" };
  const others = existing.filter((doc) => doc.key !== incoming.key);
  const evict = new Set<string>();
  const total = () =>
    incoming.size + others.filter((doc) => !evict.has(doc.key)).reduce((sum, doc) => sum + doc.size, 0);
  const unpinnedOldestFirst = others
    .filter((doc) => !doc.pinned)
    .sort((a, b) => a.lastOpenedAt - b.lastOpenedAt);
  for (const doc of unpinnedOldestFirst) {
    if (total() <= budgetBytes) break;
    evict.add(doc.key);
  }
  if (total() > budgetBytes) return { ok: false, reason: "budget-pinned" };
  // Recent-count cap: keep the newest MAX_RECENT_DOCUMENTS unpinned copies
  // (the incoming one counts when it is itself unpinned).
  const recents = [
    ...others.filter((doc) => !doc.pinned && !evict.has(doc.key)),
    ...(incoming.pinned ? [] : [incoming]),
  ].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
  for (const doc of recents.slice(MAX_RECENT_DOCUMENTS)) {
    if (doc.key !== incoming.key) evict.add(doc.key);
  }
  return { ok: true, evictKeys: [...evict] };
}

export function documentStoreErrorMessage(reason: "too-large" | "budget-pinned" | "quota"): string {
  switch (reason) {
    case "too-large":
      return "This PDF is larger than 50 MB, so it can't be kept offline on this device. It still reads online.";
    case "budget-pinned":
      return "Your pinned offline documents already fill Colosseum's 200 MB offline space on this device. Remove an offline copy first, then pin this one.";
    case "quota":
      return "This browser refused more offline storage (its quota may be full). Remove an offline copy or free device space, then try again.";
  }
}

/* ------------------------------------------------------------------ */
/* Connectivity                                                        */
/* ------------------------------------------------------------------ */

export const OFFLINE_BANNER_TEXT = "You're offline — studying from this device";
export const OFFLINE_DISABLED_REASON =
  "Needs a connection — available again when you're back online.";

/**
 * Distinguish "no network" from "signed out": a failed auth check while
 * offline must never clear the local workspace owner or bounce the
 * student to /login; their on-device decks stay studyable. Online, a
 * missing session still means signed out exactly as before.
 */
export function shouldKeepLocalOwner(input: {
  online: boolean;
  hasSession: boolean;
  explicitSignOut: boolean;
}): boolean {
  if (input.explicitSignOut) return false;
  if (input.hasSession) return true;
  return !input.online;
}
