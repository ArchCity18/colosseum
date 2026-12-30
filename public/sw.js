/* Colosseum service worker — offline study mode.
 *
 * Privacy contract (mirrors src/lib/offline.ts, asserted by tests):
 * - NEVER cache private API responses, auth/session traffic, credits,
 *   signed URLs, or server-rendered private pages (dashboard, admin).
 * - Cache only hashed static assets, public brand files, and the generic
 *   HTML/RSC shell of client-only study routes (no account data in that
 *   server output; study data lives in the per-account local workspace).
 * - Offline documents (pinned PDFs) live in IndexedDB, not here.
 */
"use strict";

const VERSION = "v4"; // bumped for the public light-theme / token CSS pass so offline shells refresh
const SHELL_CACHE = "colosseum-shell-" + VERSION;
const STATIC_CACHE = "colosseum-static-" + VERSION;
const KNOWN_CACHES = [SHELL_CACHE, STATIC_CACHE];

const SHELL_ROUTES = [
  "/flashcards",
  "/quizzes",
  "/textbook",
  "/courses",
  "/assistant",
  "/groups",
  "/planner",
  "/resources",
  "/academic",
];

const PRECACHE_PATHS = [
  "/offline.html",
  "/manifest.webmanifest",
  "/icon.svg",
  "/colosseum-logo.png",
  "/colosseum-mark.png",
];

const SIGNED_URL_PARAMS = ["token", "signature", "x-amz-signature", "expires"];

function classify(url, method) {
  if (method !== "GET") return "never";
  if (url.origin !== self.location.origin) return "never";
  const pathname = url.pathname;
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
  if (pathname === "/_next/image") {
    const inner = url.searchParams.get("url") || "";
    return inner === "/colosseum-logo.png" || inner === "/colosseum-mark.png" ? "static" : "never";
  }
  if (PRECACHE_PATHS.includes(pathname)) return "static";
  if (/^\/(icons?|favicon)/.test(pathname) || pathname === "/sw.js") return "static";
  if (SHELL_ROUTES.includes(pathname)) return "shell";
  return "network-only";
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(STATIC_CACHE);
      // Precache public assets only. A failure here must not block install.
      await Promise.allSettled(PRECACHE_PATHS.map((path) => cache.add(path)));
      // Take over promptly; the page shows an update notice and reloads on
      // the student's tap, so nobody is stranded on a stale shell.
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key.startsWith("colosseum-") && !KNOWN_CACHES.includes(key)).map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "SKIP_WAITING") {
    void self.skipWaiting();
    return;
  }
  if (data.type === "WARM_SHELL") {
    // After a signed-in online load, fetch each study-route shell so the
    // whole study area works offline later. A response is cached only if
    // it is a successful, non-redirected document for exactly that route —
    // a signed-out redirect to /login is never stored.
    event.waitUntil(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        await Promise.allSettled(
          SHELL_ROUTES.map(async (route) => {
            const existing = await cache.match(route);
            const response = await fetch(route, { credentials: "same-origin", cache: "no-store" });
            const finalPath = new URL(response.url).pathname;
            if (response.ok && !response.redirected && finalPath === route) {
              await cache.put(route, response.clone());
              // Also warm the RSC payload so in-app (soft) navigation to
              // this route works offline after a reload. The payload for
              // these client-only routes carries no account data.
              const rsc = await fetch(route, {
                credentials: "same-origin",
                cache: "no-store",
                headers: { RSC: "1" },
              });
              if (rsc.ok && !rsc.redirected && new URL(rsc.url).pathname === route) {
                await cache.put(route + "?__shell_rsc", rsc.clone());
              }
            } else if (!existing) {
              // Leave absent: offline navigation falls back to offline.html.
            }
          })
        );
      })()
    );
  }
});

async function staticFirst(request) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request, { ignoreSearch: false });
  if (cached) {
    // Stale-while-revalidate for non-hashed public files; hashed build
    // assets simply revalidate to themselves.
    fetch(request)
      .then((response) => {
        if (response.ok) return cache.put(request, response.clone());
        return undefined;
      })
      .catch(() => undefined);
    return cached;
  }
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    // A brand-mark optimizer variant that was never fetched online still
    // renders offline from the precached original.
    const url = new URL(request.url);
    if (url.pathname === "/_next/image") {
      const inner = url.searchParams.get("url") || "";
      const fallback = await cache.match(inner);
      if (fallback) return fallback;
    }
    throw error;
  }
}

async function shellNetworkFirst(request, url) {
  const cache = await caches.open(SHELL_CACHE);
  const isNavigation = request.mode === "navigate";
  const isRsc = request.headers.get("RSC") === "1" || url.searchParams.has("_rsc");
  const isPrefetch = request.headers.get("Next-Router-Prefetch") === "1";
  // Documents are keyed by pathname so ?course=… deep links hit the shell.
  // RSC payloads for these client-only routes do not vary with the query
  // (the client reads window.location itself), so they share one key.
  const cacheKey = isRsc ? url.pathname + "?__shell_rsc" : url.pathname;
  try {
    const response = await fetch(request);
    const finalPath = new URL(response.url).pathname;
    // Prefetch payloads can be partial shells; never store one as the
    // full navigation payload.
    if (response.ok && !response.redirected && finalPath === url.pathname && !isPrefetch) {
      await cache.put(cacheKey, response.clone());
    }
    return response;
  } catch (error) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
    if (isNavigation) {
      const fallback = await caches.match("/offline.html");
      if (fallback) return fallback;
    }
    throw error;
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  const decision = classify(url, request.method);
  if (decision === "never" || decision === "network-only") {
    // Private/auth/API/signed-URL traffic and everything unlisted goes
    // straight to the network. Offline navigations to uncached private
    // pages (e.g. the dashboard) get the offline fallback instead of a
    // browser error page — never a cached copy of private HTML.
    if (request.mode === "navigate" && request.method === "GET" && url.origin === self.location.origin) {
      event.respondWith(
        fetch(request).catch(async () => {
          const fallback = await caches.match("/offline.html");
          if (fallback) return fallback;
          throw new Error("offline");
        })
      );
    }
    return;
  }
  if (decision === "static") {
    event.respondWith(staticFirst(request));
    return;
  }
  event.respondWith(shellNetworkFirst(request, url));
});
