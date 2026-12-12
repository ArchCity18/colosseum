import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

const publicPaths = new Set(["/login", "/auth/callback", "/mfa", "/welcome", "/privacy"]);

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (pathname === "/auth/callback") return NextResponse.next();
  const isPublic = publicPaths.has(pathname);
  const projectUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!projectUrl || !anonKey) {
    if (isPublic) return NextResponse.next();
    if (pathname === "/") return NextResponse.redirect(new URL("/welcome", request.url));
    return NextResponse.redirect(new URL("/login", request.url));
  }

  let response = NextResponse.next({ request });
  const supabase = createServerClient(projectUrl, anonKey, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (cookiesToSet) => {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        response.headers.set("Cache-Control", "private, no-store");
      },
    },
  });

  const { data, error } = await supabase.auth.getClaims();
  const isSignedIn = Boolean(data?.claims && !error);
  const { data: assurance } = isSignedIn
    ? await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
    : { data: null };
  const needsMfa = assurance?.currentLevel === "aal1" && assurance.nextLevel === "aal2";

  if (pathname === "/mfa" && !isSignedIn) return NextResponse.redirect(new URL("/login", request.url));

  if (!isPublic && !isSignedIn) {
    if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Sign in to continue." }, { status: 401 });
    if (pathname === "/") return NextResponse.redirect(new URL("/welcome", request.url));
    return NextResponse.redirect(new URL("/login", request.url));
  }

  if (needsMfa && pathname !== "/mfa" && pathname !== "/auth/callback") {
    if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 });
    return NextResponse.redirect(new URL("/mfa", request.url));
  }

  if (pathname === "/mfa" && isSignedIn && !needsMfa) {
    return NextResponse.redirect(new URL("/", request.url));
  }

  if (pathname === "/login" && isSignedIn) {
    return NextResponse.redirect(new URL(needsMfa ? "/mfa" : "/", request.url));
  }

  if (pathname === "/welcome" && isSignedIn) {
    return NextResponse.redirect(new URL("/", request.url));
  }

  if (pathname === "/" && !isSignedIn) {
    return NextResponse.redirect(new URL("/welcome", request.url));
  }

  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"],
};
