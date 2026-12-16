"use client";

import Link from "next/link";

export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="not-found">
      <div className="brand-mark">◈</div>
      <h1>Something went wrong.</h1>
      <p>Your data is safe. Try again, and if it keeps happening, sign out and back in.</p>
      <div>
        <button className="button button-primary" onClick={reset}>Try again</button>{" "}
        <Link href="/">Return to overview</Link>
      </div>
    </main>
  );
}
