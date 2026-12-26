import { isAllowedRequestOrigin } from "./app-origin";

/**
 * Bearer-JWT support for API routes, alongside the existing cookie session.
 *
 * Security decisions (deliberate, fail-closed):
 * - If an `Authorization` header is present at all, the request is treated as
 *   bearer-authenticated ONLY. A malformed or invalid bearer token never
 *   falls back to the cookie session, so a bad token cannot silently ride a
 *   browser session and auth confusion between the two credentials is
 *   impossible. The route's `auth.getUser()` call then rejects it with 401.
 * - CSRF: cookie requests keep the exact same-origin check they had before.
 *   A well-formed bearer request is exempt from the Origin check because the
 *   credential is not ambient: a cross-site form/simple request cannot set
 *   an `Authorization` header, and a fetch that sets one triggers a CORS
 *   preflight this app never approves. This also lets non-browser clients
 *   (which send no Origin) use the API. An *invalid* bearer header gets no
 *   exemption.
 * - MFA: the proxy enforces the aal1 -> aal2 gate for cookie sessions.
 *   Bearer requests bypass the proxy (see src/proxy.ts), so routes re-check
 *   it with `requestBearerNeedsMfa` after `getUser()` has validated the
 *   token. A password-only (aal1) token for an account with a verified MFA
 *   factor is rejected exactly as the cookie flow would reject it.
 */

export type AuthorizationParse =
  | { kind: "none" }
  | { kind: "bearer"; token: string }
  | { kind: "invalid"; reason: "scheme" | "malformed" | "too-large" };

export type ApiAuthMode = "cookie" | "bearer" | "invalid-bearer";

/** Supabase access tokens are JWTs; anything else is not a usable bearer. */
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_TOKEN_LENGTH = 8192;

export function parseAuthorizationHeader(
  value: string | null | undefined,
): AuthorizationParse {
  if (value === null || value === undefined) return { kind: "none" };
  const trimmed = value.trim();
  if (!trimmed) return { kind: "invalid", reason: "malformed" };

  const match = /^Bearer[ \t]+(\S+)$/i.exec(trimmed);
  if (!match) {
    return {
      kind: "invalid",
      reason: /^Bearer\b/i.test(trimmed) ? "malformed" : "scheme",
    };
  }
  const token = match[1];
  if (token.length > MAX_TOKEN_LENGTH) {
    return { kind: "invalid", reason: "too-large" };
  }
  if (!JWT_SHAPE.test(token)) return { kind: "invalid", reason: "malformed" };
  return { kind: "bearer", token };
}

export function getApiAuthMode(headers: Headers): ApiAuthMode {
  const parsed = parseAuthorizationHeader(headers.get("authorization"));
  if (parsed.kind === "bearer") return "bearer";
  if (parsed.kind === "invalid") return "invalid-bearer";
  return "cookie";
}

/**
 * Origin/CSRF gate for mutating API routes. Identical to the previous
 * cookie-only check, except well-formed bearer requests are exempt (see
 * header comment). Invalid bearer headers are NOT exempt.
 */
export function isAllowedApiOrigin(request: {
  headers: Headers;
  nextUrl: URL;
}): boolean {
  if (getApiAuthMode(request.headers) === "bearer") return true;
  return isAllowedRequestOrigin(request);
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const segment = token.split(".")[1];
  if (!segment) return null;
  try {
    const json = Buffer.from(
      segment.replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    ).toString("utf8");
    const payload: unknown = JSON.parse(json);
    return payload && typeof payload === "object"
      ? (payload as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export type MfaFactorLike = { status?: string | null };

/**
 * True when this (already server-validated) bearer token must complete MFA
 * before using the API: the account has a verified factor but the token is
 * not aal2. Call ONLY after `auth.getUser()` succeeded for the token, so the
 * `aal` claim read here belongs to a token Supabase accepted. Undecodable
 * payloads fail closed when a verified factor exists.
 */
export function bearerTokenNeedsMfa(
  token: string,
  factors: readonly MfaFactorLike[] | null | undefined,
): boolean {
  const hasVerifiedFactor = (factors ?? []).some(
    (factor) => factor?.status === "verified",
  );
  if (!hasVerifiedFactor) return false;
  return decodeJwtPayload(token)?.aal !== "aal2";
}

/**
 * Route-level MFA gate. Cookie requests return false here because the proxy
 * already enforced the gate for them; bearer requests are checked here.
 */
export function requestBearerNeedsMfa(
  request: { headers: Headers },
  user: { factors?: readonly MfaFactorLike[] | null },
): boolean {
  const parsed = parseAuthorizationHeader(
    request.headers.get("authorization"),
  );
  if (parsed.kind !== "bearer") return false;
  return bearerTokenNeedsMfa(parsed.token, user.factors);
}
