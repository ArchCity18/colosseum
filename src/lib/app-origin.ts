export const PRODUCTION_APP_ORIGIN = "https://colosseum-mrle.onrender.com";

export function isLocalHostname(hostname: string) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname.endsWith(".localhost");
}

function parseOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const isSecure = url.protocol === "https:";
    const isLocalDev = url.protocol === "http:" && isLocalHostname(url.hostname);
    return isSecure || isLocalDev ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * Canonical app origin. Set NEXT_PUBLIC_APP_URL for a custom domain, staging,
 * or preview environment instead of editing code; production Render remains
 * the fallback so existing OAuth configuration keeps working.
 */
export function getConfiguredAppOrigin(): string {
  return parseOrigin(process.env.NEXT_PUBLIC_APP_URL) ?? PRODUCTION_APP_ORIGIN;
}

export function getRequestAppOrigin(requestUrl: URL) {
  if (process.env.NODE_ENV !== "production" && isLocalHostname(requestUrl.hostname)) {
    return requestUrl.origin;
  }
  return getConfiguredAppOrigin();
}

export function getBrowserAppOrigin(currentOrigin: string) {
  const currentUrl = new URL(currentOrigin);
  return isLocalHostname(currentUrl.hostname) ? currentUrl.origin : getConfiguredAppOrigin();
}

/**
 * Same-origin check for mutating API routes. Behind a proxy the request URL
 * can carry an internal host, so accept either the request's own origin or
 * the configured public origin — and nothing else.
 */
export function isAllowedRequestOrigin(request: { headers: Headers; nextUrl: URL }): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  return origin === request.nextUrl.origin || origin === getConfiguredAppOrigin();
}
