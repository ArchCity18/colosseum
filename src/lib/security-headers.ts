/** Per-request nonce CSP (Stage D). Script unsafe-inline removed; style
 * unsafe-inline remains for Next/font/inline style props (lower risk, no
 * script execution). Nonce forces dynamic rendering — documented tradeoff. */
export function contentSecurityPolicy(nonce: string, env: Record<string,string|undefined> = process.env): string {
  let supabase = "https://*.supabase.co", ws = "wss://*.supabase.co";
  try { const u = new URL(env.NEXT_PUBLIC_SUPABASE_URL ?? ""); supabase = u.origin; ws = `${u.protocol === "https:" ? "wss" : "ws"}://${u.host}`; } catch {}
  const dev = env.NODE_ENV !== "production" ? " 'unsafe-eval'" : "";
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' https://challenges.cloudflare.com${dev}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    `connect-src 'self' ${supabase} ${ws} https://challenges.cloudflare.com`,
    "frame-ancestors 'none'",
    `frame-src 'self' blob: ${supabase} https://challenges.cloudflare.com`,
    "worker-src 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'self'",
  ].join("; ");
}
