"use client";

import Link from "next/link";
import Image from "next/image";
import { FormEvent, Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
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

const PRODUCTION_APP_ORIGIN = "https://colosseum-mrle.onrender.com";

function getAppOrigin() {
  const configuredOrigin = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configuredOrigin) {
    try {
      const parsed = new URL(configuredOrigin);
      if (parsed.protocol === "https:" && !isLocalHostname(parsed.hostname)) return parsed.origin;
    } catch {
      // Ignore malformed or local deployment values.
    }
  }

  const current = new URL(window.location.origin);
  if (isLocalHostname(current.hostname)) return current.origin;
  return PRODUCTION_APP_ORIGIN;
}

function isLocalHostname(hostname: string) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname.endsWith(".localhost");
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <section className="auth-page-premium">
          <div className="auth-card-premium">Loading sign-in…</div>
        </section>
      }
    >
      <LoginForm />
    </Suspense>
  );
}

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [mode, setMode] = useState<Mode>(() =>
    params.get("mode") === "signup"
      ? "signup"
      : params.get("mode") === "recovery"
        ? "new-password"
        : "signin"
  );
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
    const callbackUrl = `${getAppOrigin()}/auth/callback`;
    try {
      if (mode === "signin") {
        const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (error) show(error.message, "error");
        else {
          router.replace("/");
          router.refresh();
        }
      } else if (mode === "signup") {
        if (password.length < 8) {
          show("Choose a password with at least 8 characters.", "error");
          setBusy(false);
          return;
        }
        if (name.trim().length < 2) {
          show("Enter your name so we can set up your profile.", "error");
          setBusy(false);
          return;
        }
        const { data, error } = await supabase.auth.signUp({
          email: email.trim(),
          password,
          options: { data: { display_name: name.trim() }, emailRedirectTo: callbackUrl },
        });
        if (error) show(error.message, "error");
        else if (data.session) {
          show("Your account is ready.", "success");
          router.replace("/");
          router.refresh();
        } else {
          show("Check your email for a confirmation link to finish setting up your account.", "success");
        }
      } else if (mode === "reset") {
        const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
          redirectTo: `${callbackUrl}?next=${encodeURIComponent("/login?mode=recovery")}`,
        });
        if (error) show(error.message, "error");
        else show("If an account exists for that email, a reset link has been sent.", "success");
      } else {
        if (password.length < 8) {
          show("Choose a password with at least 8 characters.", "error");
          setBusy(false);
          return;
        }
        const { error } = await supabase.auth.updateUser({ password });
        if (error) show(error.message, "error");
        else {
          setPassword("");
          setMode("signin");
          router.replace("/login?updated=1");
          show("Password updated. Sign in with your new password.", "success");
        }
      }
    } catch {
      show("Something interrupted that request. Check your connection and try again.", "error");
    } finally {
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
        options: { redirectTo: `${getAppOrigin()}/auth/callback?next=%2F` },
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
            <h2>Study groups, coursework, and grades in one workspace.</h2>
            <p>
              Collaborate with classmates in shared rooms while keeping your academic record private
              to your account.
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
                onClick={() => {
                  setMode("signup");
                  setMessage("");
                }}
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
                onClick={() => {
                  setMode("signin");
                  setMessage("");
                }}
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
                    minLength={8}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder={mode === "signin" ? "Enter your password" : "At least 8 characters"}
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
                onClick={() => {
                  setMode("reset");
                  setMessage("");
                }}
              >
                Forgot password?
              </button>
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
              onClick={() => {
                setMode("signin");
                setMessage("");
              }}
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
              We’ll email a confirmation link before enabling your account.
            </small>
          )}

          <div className="auth-card-footer">
            <span>Colosseum</span>
            <span>·</span>
            <Link href="/help">Help</Link>
            <span>·</span>
            <Link href="/privacy">Privacy</Link>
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
