import { createServerClient } from "@supabase/ssr";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { parseAuthorizationHeader } from "../api-auth";
import { sessionCookieOptions } from "../auth-security";

/**
 * Server Supabase client for pages and API routes.
 *
 * - No `request`, or a request without an `Authorization` header: the
 *   existing cookie-session client (unchanged). Pages keep calling
 *   `createClient()` with no argument.
 * - A request with an `Authorization` header: a bearer client built with
 *   @supabase/supabase-js carrying `Authorization: Bearer <token>` on every
 *   Auth/PostgREST/Storage call, with no cookie persistence, no session
 *   storage, and no token refresh. Cookies are not read at all.
 * - A malformed/invalid bearer header still gets a bearer client, but with
 *   a fixed invalid token, so `auth.getUser()` and RLS queries fail closed
 *   (401) instead of silently falling back to any cookie session. The raw
 *   header value is never forwarded.
 *
 * Routes must still call `auth.getUser()` to validate the credential; this
 * factory only selects which credential the client presents.
 */
/** Every Supabase call gets a hard 60s ceiling (storage downloads incl.). */
function timedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const timeout = AbortSignal.timeout(60_000);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(input, { ...init, signal });
}

export async function createClient(request?: { headers: Headers }) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return null;

  const authorization = request?.headers.get("authorization") ?? null;
  if (authorization !== null) {
    const parsed = parseAuthorizationHeader(authorization);
    const token = parsed.kind === "bearer" ? parsed.token : "invalid";
    return createSupabaseClient(url, key, {
      global: { headers: { Authorization: `Bearer ${token}` }, fetch: timedFetch },
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
  }

  const cookieStore = await cookies();
  return createServerClient(url, key, {
    cookieOptions: sessionCookieOptions(),
    global: { fetch: timedFetch },
    cookies: {
      getAll: () => cookieStore.getAll(),
      setAll: (values) => {
        try { values.forEach(({ name, value, options }) => cookieStore.set(name, value, options)); } catch { /* Server component: middleware owns refresh writes. */ }
      },
    },
  });
}
