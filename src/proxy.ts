import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { getRequestAppOrigin } from "@/lib/app-origin";
import { isPrivatePath, isPublicPath } from "@/lib/site";
import { sessionCookieOptions } from "@/lib/auth-security";
import { contentSecurityPolicy } from "@/lib/security-headers";

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const appOrigin = getRequestAppOrigin(new URL(request.url));
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const csp = contentSecurityPolicy(nonce);
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  const withCsp = <T extends NextResponse>(r: T): T => { r.headers.set("Content-Security-Policy", csp); return r; };
  const nextResponse = () => withCsp(NextResponse.next({ request: { headers: requestHeaders } }));
  let refreshedCookies: { name: string; value: string; options?: object }[] = [];
  const redirectTo = (path: string) => {
    const r = withCsp(NextResponse.redirect(new URL(path, appOrigin)));
    refreshedCookies.forEach(({ name, value, options }) => r.cookies.set(name, value, options as never));
    return r;
  };
  if (pathname === "/auth/callback") return nextResponse();
  // Health ping, robots, and sitemap must stay public and cheap:
  // no session lookup, no MFA gate.
  if (
    pathname === "/api/ping" || pathname === "/robots.txt" || pathname === "/sitemap.xml" ||
    pathname === "/sw.js" || pathname === "/offline.html" || pathname === "/manifest.webmanifest"
  ) {
    return nextResponse();
  }
  // Bearer API clients carry no cookies, so the cookie session/MFA gate
  // below cannot judge them. Defer any /api/ request that presents an
  // Authorization header to its route handler, which validates the token
  // with auth.getUser(), re-checks MFA for bearer tokens, and never falls
  // back to a cookie session when the bearer credential is invalid.
  // Cookie requests (no Authorization header) are gated exactly as before.
  if (pathname.startsWith("/api/") && request.headers.has("authorization")) {
    return nextResponse();
  }
  const isPublic = isPublicPath(pathname);
  // Unknown URLs fall through to the real 404 page. Only known private
  // routes send a signed-out visitor to sign in.
  const isKnownPrivate = isPrivatePath(pathname) || pathname.startsWith("/api/");
  if (!isPublic && !isKnownPrivate) return nextResponse();
  const projectUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!projectUrl || !anonKey) {
    if (isPublic) return nextResponse();
    if (pathname === "/") return redirectTo("/welcome");
    return redirectTo("/login");
  }

  let response = nextResponse();
  const supabase = createServerClient(projectUrl, anonKey, {
    cookieOptions: sessionCookieOptions(),
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (cookiesToSet) => {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        response = nextResponse();
        refreshedCookies = cookiesToSet;
        cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        response.headers.set("Cache-Control", "private, no-store");
      },
    },
  });

  const { data, error } = await supabase.auth.getClaims();
  const isSignedIn = Boolean(data?.claims && !error);
  const assuranceResult = isSignedIn
    ? await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
    : { data: null, error: null };
  const assurance = assuranceResult.data;
  const assuranceError = assuranceResult.error;
  const needsMfa = assurance?.currentLevel === "aal1" && assurance.nextLevel === "aal2";
  // Fail closed: an assurance lookup failure must not wave an aal1 session
  // into private routes (RLS backstops data, but the gate itself holds).
  const assuranceUnknown = isSignedIn && (Boolean(assuranceError) || !assurance);

  if (pathname === "/mfa" && !isSignedIn) return redirectTo("/login");

  if (!isPublic && !isSignedIn) {
    if (pathname.startsWith("/api/")) return withCsp(NextResponse.json({ error: "Sign in to continue." }, { status: 401 }));
    if (pathname === "/") return redirectTo("/welcome");
    return redirectTo(`/login?next=${encodeURIComponent(pathname + request.nextUrl.search)}`);
  }

  if ((needsMfa || assuranceUnknown) && isKnownPrivate && pathname !== "/auth/callback" && pathname !== "/mfa") {
    if (pathname.startsWith("/api/")) return withCsp(NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 }));
    return redirectTo("/mfa");
  }

  if (pathname === "/mfa" && isSignedIn && !needsMfa && !assuranceUnknown) {
    return redirectTo("/");
  }

  const loginState = request.nextUrl.searchParams.get("mode");
  const isAuthNotice = loginState === "recovery" || request.nextUrl.searchParams.has("verified") || request.nextUrl.searchParams.has("updated");
  if (pathname === "/login" && isSignedIn && !isAuthNotice) {
    return redirectTo(needsMfa ? "/mfa" : "/");
  }

  if (pathname === "/welcome" && isSignedIn) {
    return redirectTo("/");
  }

  if (pathname === "/" && !isSignedIn) {
    return redirectTo("/welcome");
  }

  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|sw.js|offline.html|manifest.webmanifest|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|txt|xml)$).*)"],
};
