"use client";

import { FormEvent, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { ArrowRight, LoaderCircle, ShieldCheck } from "lucide-react";

export function MfaChallenge() {
  const router = useRouter();
  const [factorId, setFactorId] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void (async () => {
      const supabase = createClient();
      if (!supabase) { router.replace("/login"); return; }
      const [{ data: userData }, { data: factorData, error: factorError }] = await Promise.all([supabase.auth.getUser(), supabase.auth.mfa.listFactors()]);
      if (!active) return;
      if (!userData.user) { router.replace("/login"); return; }
      const factor = factorData?.totp?.find((item) => item.status === "verified");
      if (factorError || !factor) setError("We couldn’t find an active authenticator for this account. Contact support for help restoring access.");
      else setFactorId(factor.id);
      setLoading(false);
    })();
    return () => { active = false; };
  }, [router]);

  async function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const supabase = createClient();
    if (!supabase || !factorId) return;
    setBusy(true); setError("");
    const { data: challenge, error: challengeError } = await supabase.auth.mfa.challenge({ factorId });
    if (challengeError) { setError("Couldn’t start verification. Please try again."); setBusy(false); return; }
    const { error: verifyError } = await supabase.auth.mfa.verify({ factorId, challengeId: challenge.id, code: code.replace(/\s/g, "") });
    if (verifyError) { setError("That code didn’t match. Check your authenticator and try the current code."); setBusy(false); return; }
    router.replace("/"); router.refresh();
  }

  async function signOut() { const supabase = createClient(); if (supabase) await supabase.auth.signOut(); router.replace("/login"); router.refresh(); }

  return <main className="mfa-page"><section className="mfa-challenge-card"><div className="mfa-challenge-icon"><ShieldCheck size={23}/></div><span className="panel-kicker">ACCOUNT SECURITY</span><h1>One more step</h1><p>Enter the current six-digit code from your authenticator app to continue to Colosseum.</p>{loading ? <p className="mfa-muted">Checking your authenticator…</p> : factorId ? <form onSubmit={verify} className="mfa-challenge-form"><label htmlFor="mfa-login-code">Authenticator code</label><input id="mfa-login-code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,8}" maxLength={8} value={code} onChange={(event) => setCode(event.target.value)} placeholder="000000" autoFocus required/><button className="button button-primary" disabled={busy || code.replace(/\D/g, "").length !== 6}>{busy ? <><LoaderCircle size={15} className="mfa-spin"/>Checking…</> : <>Verify and continue <ArrowRight size={15}/></>}</button></form> : null}{error && <p className="mfa-message mfa-error" role="alert">{error}</p>}<button type="button" className="mfa-signout-link" onClick={() => void signOut()}>Having trouble? Sign out and try another account</button></section></main>;
}
