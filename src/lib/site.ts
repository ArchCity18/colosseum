// Single source for public site facts used across landing, auth, help,
// terms, and privacy. The contact address is the one already published on
// the privacy page — keep every public surface pointing at the same inbox.
export const SITE_URL = "https://colosseum-mrle.onrender.com";
export const CONTACT_EMAIL = "ahwirengachilles@gmail.com";

// Routes anyone may open without an account. The proxy and the app shell
// both read this list so a public page can never bounce to /login or
// render inside the signed-in workspace chrome by accident.
export const PUBLIC_PATHS = [
  "/login",
  "/auth/callback",
  "/mfa",
  "/welcome",
  "/privacy",
  "/terms",
  "/help",
  "/robots.txt",
  "/sitemap.xml",
  "/api/ping",
] as const;

// Routes that exist but require an account. Anything that is neither
// public nor listed here is an unknown URL and must render the real 404
// page instead of silently redirecting a visitor to the sign-in form.
export const PRIVATE_PATH_PREFIXES = [
  "/academic",
  "/admin",
  "/assistant",
  "/courses",
  "/flashcards",
  "/groups",
  "/planner",
  "/quizzes",
  "/resources",
  "/settings",
  "/textbook",
] as const;

export function isPublicPath(pathname: string) {
  return (PUBLIC_PATHS as readonly string[]).includes(pathname);
}

export function isPrivatePath(pathname: string) {
  return (
    pathname === "/" ||
    PRIVATE_PATH_PREFIXES.some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
    )
  );
}
