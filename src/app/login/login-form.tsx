"use client";

import Link from "next/link";
import Image from "next/image";
import { FormEvent, useRef, useState } from "react";
import Script from "next/script";
import { captchaGate, captchaRequired, captchaSiteKey } from "@/lib/captcha";
import { friendlyAuthError, passwordPolicyError, safeNextPath } from "@/lib/auth-security";
import { useRouter, useSearchParams } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { getBrowserAppOrigin } from "@/lib/app-origin";
import { CONTACT_EMAIL } from "@/lib/site";
import {
  ArrowLeft,
  ArrowRight,
  Eye,
  EyeOff,
  LockKeyhole,
  Mail,
  ShieldCheck,
  User,
} from "lucide-react";

type Mode = "signin" | "signup" | "reset" | "new-password";

function getAppOrigin() {
  return getBrowserAppOrigin(window.location.origin);
}

export function LoginForm({ nonce }: { nonce?: string }) {
  const router = useRouter();
  const params = useSearchParams();
  const nextPath = safeNextPath(params.get("next"));
  // The URL is the source of truth for the auth view, so Back, refresh,
  // and shared links (e.g. /login?mode=reset from Help) all land on the
  // right form.
  const mode: Mode =
    params.get("mode") === "signup"
      ? "signup"
      : params.get("mode") === "reset"
        ? "reset"
        : params.get("mode") === "recovery"
          ? "new-password"
          : "signin";

  function switchMode(next: Mode) {
    setMessage("");
    setCaptchaToken(null);
    const query =
      next === "signin" ? "" : `?mode=${next === "new-password" ? "recovery" : next}`;
    router.push(`/login${query}`, { scroll: false });
  }
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [message, setMessage] = useState(() =>
    params.get("verified") === "1"
      ? "Email confirmed. You can sign in now."
      : params.get("updated") === "1"
        ? "Password updated. Sign in with your new password."
        : params.get("error")
          ? "That email link is invalid or has expired. Request a new one and try again."
          : ""
  );
  const [messageType, setMessageType] = useState<"error" | "success" | "info">(() =>
    params.get("error")
      ? "error"
      : params.get("verified") === "1" || params.get("updated") === "1"
        ? "success"
        : "info"
  );
  const [busy, setBusy] = useState(false);
  const turnstileKey = captchaSiteKey();
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const captchaRef = useRef<HTMLDivElement>(null);
  const captchaWidget = useRef<string | null>(null);
  function renderCaptcha() {
    const w = window as unknown as { turnstile?: { render: (el: HTMLElement, o: object) => string; reset: (id?: string) => void } };
    if (!turnstileKey || !captchaRef.current || !w.turnstile || captchaWidget.current) return;
    captchaWidget.current = w.turnstile.render(captchaRef.current, {
      sitekey: turnstileKey,
      callback: (t: string) => setCaptchaToken(t),
      "expired-callback": () => setCaptchaToken(null),
      "error-callback": () => setCaptchaToken(null),
    });
  }
  function resetCaptcha() {
    const w = window as unknown as { turnstile?: { reset: (id?: string) => void } };
    setCaptchaToken(null);
    if (captchaWidget.current) w.turnstile?.reset(captchaWidget.current);
  }
  const connected = Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  );

  function show(text: string, type: "error" | "success" | "info" = "info") {
    setMessage(text);
    setMessageType(type);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    const supabase = createClient();
    if (!supabase) {
      show("Sign-in isn’t connected yet. Ask your workspace admin to finish account setup.", "error");
      setBusy(false);
      return;
    }
    const gate = captchaGate(mode, turnstileKey, captchaToken);
    if (!gate.ok) { show(gate.message, "error"); setBusy(false); return; }
    const callbackUrl = `${getAppOrigin()}/auth/callback`;
    try {
      if (mode === "signin") {
        const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password, options: { captchaToken: captchaToken ?? undefined } });
        if (error) show(friendlyAuthError(error.message, mode), "error");
        else {
          router.replace(nextPath);
          router.refresh();
        }
      } else if (mode === "signup") {
        const policyError = passwordPolicyError(password, email);
        if (policyError) { show(policyError, "error"); setBusy(false); return; }
        if (name.trim().length < 2) {
          show("Enter your name so we can set up your profile.", "error");
          setBusy(false);
          return;
        }
        const { data, error } = await supabase.auth.signUp({
          email: email.trim(),
          password,
          options: { data: { display_name: name.trim() }, emailRedirectTo: callbackUrl, captchaToken: captchaToken ?? undefined },
        });
        if (error) show(friendlyAuthError(error.message, mode), "error");
        else if (data.session) {
          show("Your account is ready.", "success");
          router.replace(nextPath);
          router.refresh();
        } else {
          show("Check your email for a confirmation link to finish setting up your account.", "success");
        }
      } else if (mode === "reset") {
        const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
          captchaToken: captchaToken ?? undefined,
          redirectTo: `${callbackUrl}?next=${encodeURIComponent("/login?mode=recovery")}`,
        });
        if (error) show(friendlyAuthError(error.message, mode), "error");
        else show("If an account exists for that email, a reset link has been sent.", "success");
      } else {
        const policyError = passwordPolicyError(password, email);
        if (policyError) { show(policyError, "error"); setBusy(false); return; }
        const { error } = await supabase.auth.updateUser({ password });
        if (error) show(friendlyAuthError(error.message, mode), "error");
        else {
          await supabase.auth.signOut();
          setPassword("");
          router.replace("/login?updated=1");
          show("Password updated. Sign in with your new password.", "success");
        }
      }
    } catch {
      show("Something interrupted that request. Check your connection and try again.", "error");
    } finally {
      resetCaptcha();
      setBusy(false);
    }
  }

  async function continueWithGoogle() {
    const supabase = createClient();
    if (!supabase) {
      show("Sign-in isn’t connected yet. Ask your workspace admin to finish account setup.", "error");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: `${getAppOrigin()}/auth/callback?next=${encodeURIComponent(nextPath)}` },
      });
      if (error) {
        show("Google sign-in could not start. Check your Supabase Auth configuration.", "error");
      }
    } catch {
      show("Google sign-in could not start. Check your connection and try again.", "error");
    } finally {
      setBusy(false);
    }
  }

  const copy = {
    signin: {
      title: "Sign in",
      description: "Access your study groups, courses, and academic record.",
      button: "Sign in",
      pending: "Signing in…",
    },
    signup: {
      title: "Create account",
      description: "Set up your Colosseum workspace.",
      button: "Create account",
      pending: "Creating account…",
    },
    reset: {
      title: "Reset password",
      description: "Enter your email to receive a password reset link.",
      button: "Send reset link",
      pending: "Sending link…",
    },
    "new-password": {
      title: "Choose a new password",
      description: "Enter a new password for your account.",
      button: "Update password",
      pending: "Updating…",
    },
  }[mode];

  return (
    <section className="auth-page-premium">
      <Link href="/welcome" className="auth-back-link">
        <ArrowLeft size={14} /> Back to Colosseum
      </Link>

      <div className="auth-layout">
        <aside className="auth-story">
          <Link href="/" className="auth-brand" aria-label="Colosseum home">
            <Image src="/colosseum-logo.png" width={1265} height={304} alt="" priority />
          </Link>
          <div className="auth-story-copy">
            <h2>Eddy helps you prepare. Your grades stay yours.</h2>
            <p>
              Bring a PDF, lecture slides, a spreadsheet or a photo, and Eddy helps turn it into
              flashcards, quizzes and an exam plan — nothing runs or spends without your approval.
              Study groups are shared; your academic record stays private to your account.
            </p>
          </div>
          <div className="auth-story-footer">
            <ShieldCheck size={15} /> Academic records stay private by default.
          </div>
        </aside>

        <div className="auth-card-premium">
          <div className="auth-mobile-brand">
            <Image src="/colosseum-logo.png" width={1265} height={304} alt="Colosseum — Learn, Collaborate, Excel" />
          </div>
          <h1>{copy.title}</h1>
          <p>{copy.description}</p>

          {!connected && (
            <div className="auth-connection-note">
              <ShieldCheck size={15} />
              <span>Account sign-in isn’t configured yet.</span>
            </div>
          )}

          {mode === "signin" && (
            <div className="auth-mode-switch">
              <span>New to Colosseum?</span>
              <button
                type="button"
onClick={() => switchMode("signup")}
              >
                Create an account <ArrowRight size={13} />
              </button>
            </div>
          )}

          {mode === "signup" && (
            <div className="auth-mode-switch">
              <span>Already have an account?</span>
              <button
                type="button"
onClick={() => switchMode("signin")}
              >
                Sign in <ArrowRight size={13} />
              </button>
            </div>
          )}

          {(mode === "signin" || mode === "signup") && (
            <>
              <button
                type="button"
                className="google-auth-button"
                onClick={continueWithGoogle}
                disabled={busy || !connected}
              >
                <GoogleMark />
                Continue with Google
              </button>
              <div className="auth-divider">
                <span>or</span>
              </div>
            </>
          )}

          <form onSubmit={submit}>
            {mode === "signup" && (
              <label htmlFor="auth-name">
                Name
                <span className="auth-input-wrap">
                  <User size={15} />
                  <input
                    id="auth-name"
                    name="name"
                    autoComplete="name"
                    required
                    minLength={2}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="Your name"
                  />
                </span>
              </label>
            )}

            {mode !== "new-password" && (
              <label htmlFor="auth-email">
                Email address
                <span className="auth-input-wrap">
                  <Mail size={15} />
                  <input
                    id="auth-email"
                    name="email"
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    placeholder="you@example.com"
                  />
                </span>
              </label>
            )}

            {mode !== "reset" && (
              <label htmlFor="auth-password">
                {mode === "new-password" ? "New password" : "Password"}
                <span className="auth-input-wrap">
                  <LockKeyhole size={15} />
                  <input
                    id="auth-password"
                    name="password"
                    type={showPassword ? "text" : "password"}
                    autoComplete={mode === "signin" ? "current-password" : "new-password"}
                    required
                    minLength={mode === "signin" ? undefined : 8}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder={mode === "signin" ? "Enter your password" : "At least 12 characters"}
                  />
                  <button
                    type="button"
                    className="password-visibility"
                    aria-label={showPassword ? "Hide password" : "Show password"}
                    onClick={() => setShowPassword((value) => !value)}
                  >
                    {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </span>
                {mode !== "signin" && <small className="auth-field-hint">Use at least 8 characters.</small>}
              </label>
            )}

            {mode === "signin" && (
              <button
                type="button"
                className="auth-forgot-link"
onClick={() => switchMode("reset")}
              >
                Forgot password?
              </button>
            )}

            {captchaRequired(mode, turnstileKey) && (
              <>
                <Script nonce={nonce} src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" strategy="afterInteractive" onLoad={renderCaptcha} />
                <div ref={captchaRef} aria-label="Security check" style={{ minHeight: 65 }} />
              </>
            )}
            <button className="button button-primary auth-submit" disabled={busy || !connected}>
              {busy ? copy.pending : copy.button}
              <ArrowRight size={15} />
            </button>
          </form>

          {message && (
            <div role="status" aria-live="polite" className={`auth-message auth-message-${messageType}`}>
              {message}
            </div>
          )}

          {mode === "reset" && (
            <button
              type="button"
              className="auth-return-link"
onClick={() => switchMode("signin")}
            >
              Back to sign in
            </button>
          )}

          {mode === "new-password" && (
            <small className="auth-privacy-note">
              This reset link is single-use and may expire. Request another link if needed.
            </small>
          )}

          {mode === "signup" && (
            <small className="auth-privacy-note">
              We’ll email a confirmation link before enabling your account. By creating an
              account you agree to the <Link href="/terms">terms of use</Link> and{" "}
              <Link href="/privacy">privacy policy</Link>.
            </small>
          )}

          <div className="auth-card-footer">
            <span>Colosseum</span>
            <span>·</span>
            <Link href="/help">Help</Link>
            <span>·</span>
            <Link href="/terms">Terms</Link>
            <span>·</span>
            <Link href="/privacy">Privacy policy</Link>
            <span>·</span>
            <a href={`mailto:${CONTACT_EMAIL}`}>Contact</a>
          </div>
        </div>
      </div>
    </section>
  );
}

function GoogleMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 48 48" className="google-mark">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.74 7.18l7.73 6C44.43 37.97 47 31.9 47 24.55z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59A14.2 14.2 0 0 1 9.75 24c0-1.59.27-3.13.76-4.59l-7.98-6.2A23.9 23.9 0 0 0 0 24c0 3.88.93 7.56 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.94-2.13 15.92-5.8l-7.73-6c-2.15 1.45-4.9 2.3-8.19 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}
