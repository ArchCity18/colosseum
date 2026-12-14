export const PRODUCTION_APP_ORIGIN = "https://colosseum-mrle.onrender.com";

export function isLocalHostname(hostname: string) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname.endsWith(".localhost");
}

export function getRequestAppOrigin(requestUrl: URL) {
  if (process.env.NODE_ENV !== "production" && isLocalHostname(requestUrl.hostname)) {
    return requestUrl.origin;
  }
  return PRODUCTION_APP_ORIGIN;
}

export function getBrowserAppOrigin(currentOrigin: string) {
  const currentUrl = new URL(currentOrigin);
  return isLocalHostname(currentUrl.hostname) ? currentUrl.origin : PRODUCTION_APP_ORIGIN;
}
