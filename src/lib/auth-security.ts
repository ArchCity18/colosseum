/** Shared auth-boundary helpers (Stage D). Pure for unit tests. */
export function safeNextPath(value: string | null | undefined): string {
  if (!value || value.length > 2048) return "/";
  if (value === "/login?mode=recovery") return value;
  // Reject controls/backslash before URL parsing: browsers strip tabs and
  // newlines and treat backslashes as slashes, turning /\evil or /<tab>/evil
  // into protocol-relative off-site redirects.
  if (/[\u0000-\u0020\u007f\\]/.test(value)) return "/";
  if (!value.startsWith("/") || value.startsWith("//")) return "/";
  try {
    const url = new URL(value, "https://colosseum.invalid");
    if (url.origin !== "https://colosseum.invalid") return "/";
    if (url.pathname === "/login" || url.pathname.startsWith("/auth/")) return "/";
    return `${url.pathname}${url.search}${url.hash}`;
  } catch { return "/"; }
}
const COMMON = new Set(["password1234","123456789012","qwerty123456","letmein12345","colosseum123","password12345"]);
export function passwordPolicyError(password: string, email = ""): string | null {
  if (password.length < 12) return "Choose a password with at least 12 characters.";
  if (password.length > 128) return "Choose a password with at most 128 characters.";
  const lower = password.toLowerCase();
  if (COMMON.has(lower) || /^(.)\1+$/.test(password)) return "Choose a less predictable password.";
  const local = email.trim().toLowerCase().split("@")[0];
  if (local.length >= 4 && lower.includes(local)) return "Do not use your email name in your password.";
  return null;
}
/** Never echo raw GoTrue errors (account/config enumeration) to the form. */
export function friendlyAuthError(message: string, mode: string): string {
  const m = message.toLowerCase();
  if (m.includes("invalid login credentials")) return "Email or password is incorrect.";
  if (m.includes("email not confirmed")) return "Confirm your email first, then sign in.";
  if (m.includes("already registered") || m.includes("already exists")) return "An account may already exist for that email. Try signing in or resetting your password.";
  if (m.includes("rate limit") || m.includes("too many")) return "Too many attempts. Wait a few minutes, then try again.";
  if (m.includes("captcha")) return "Complete the security check, then try again.";
  if (m.includes("password")) return "That password does not meet the account password policy. Choose a longer, less predictable password.";
  return mode === "reset" ? "If an account exists for that email, a reset link has been sent." : "That did not work. Check your details and try again.";
}
export const SESSION_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
export function sessionCookieOptions(env: Record<string,string|undefined> = process.env) {
  return {
    // JS-readable is required by the browser Supabase client (realtime,
    // storage, sync); HttpOnly needs a BFF refactor, scoped pre-Founding-150.
    // Secure + 30-day cap + nonce CSP bound the theft window meanwhile.
    secure: env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    maxAge: SESSION_COOKIE_MAX_AGE_SECONDS,
  };
}
