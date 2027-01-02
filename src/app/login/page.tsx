import { Suspense } from "react";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { LoginForm } from "./login-form";

const TITLES: Record<string, { title: string; description: string }> = {
  signup: {
    title: "Create account",
    description: "Create a free Colosseum account for study groups, flashcards, and private academic tracking.",
  },
  reset: {
    title: "Reset password",
    description: "Request a password reset link for your Colosseum account.",
  },
  recovery: {
    title: "Choose a new password",
    description: "Set a new password for your Colosseum account.",
  },
  signin: {
    title: "Sign in",
    description: "Sign in to your Colosseum study groups, courses, and academic record.",
  },
};

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}): Promise<Metadata> {
  const params = await searchParams;
  const mode = typeof params.mode === "string" ? params.mode : "signin";
  const copy = TITLES[mode] ?? TITLES.signin;
  return { ...copy, alternates: { canonical: "/login" } };
}

export default async function LoginPage() {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <Suspense
      fallback={
        <section className="auth-page-premium">
          <div className="auth-card-premium">Loading sign-in…</div>
        </section>
      }
    >
      <LoginForm nonce={nonce} />
    </Suspense>
  );
}
