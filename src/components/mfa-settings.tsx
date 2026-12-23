"use client";

import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { Check, LoaderCircle, ShieldCheck, Smartphone } from "lucide-react";

type TotpFactor = { id: string; status: "verified" | "unverified"; friendly_name?: string };
type Setup = { id: string; qrCode: string; secret: string };

export function MfaSettings() {
  const [factors, setFactors] = useState<TotpFactor[]>([]);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [code, setCode] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function refresh() {
    const supabase = createClient();
    if (!supabase) { setError("Account security isn’t connected right now."); setLoading(false); return; }
    const { data, error: listError } = await supabase.auth.mfa.listFactors();
    if (listError) setError("Couldn’t load your authenticator settings. Refresh and try again.");
    else setFactors((data.totp ?? []).filter((factor) => factor.status === "verified"));
    setLoading(false);
  }

  useEffect(() => {
    let active = true;
    void (async () => {
      const supabase = createClient();
      if (!supabase) { if (active) { setError("Account security isn’t connected right now."); setLoading(false); } return; }
      const { data, error: listError } = await supabase.auth.mfa.listFactors();
      if (!active) return;
      if (listError) setError("Couldn’t load your authenticator settings. Refresh and try again.");
      else setFactors((data.totp ?? []).filter((factor) => factor.status === "verified"));
      setLoading(false);
    })();
    return () => { active = false; };
  }, []);

  async function beginSetup() {
    const supabase = createClient();
    if (!supabase) return;
    setBusy(true); setError(""); setMessage("");
    // Clear abandoned unverified factors so the fixed friendly name is free.
    const { data: existing } = await supabase.auth.mfa.listFactors();
    for (const factor of existing?.totp ?? []) {
      if ((factor.status as string) === "unverified") await supabase.auth.mfa.unenroll({ factorId: factor.id });
    }
    const { data, error: enrollError } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: "Colosseum authenticator" });
    if (enrollError) setError("Couldn’t start authenticator setup. Please try again.");
    else setSetup({ id: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret });
    setBusy(false);
  }

  async function confirmSetup(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!setup) return;
    const supabase = createClient();
    if (!supabase) return;
    setBusy(true); setError("");
    const { data: challenge, error: challengeError } = await supabase.auth.mfa.challenge({ factorId: setup.id });
    if (challengeError) { setError("Couldn’t check that code. Try again."); setBusy(false); return; }
    const { error: verifyError } = await supabase.auth.mfa.verify({ factorId: setup.id, challengeId: challenge.id, code: code.replace(/\s/g, "") });
    if (verifyError) setError("That code didn’t match. Check your authenticator app and try the current code.");
    else { setSetup(null); setCode(""); setMessage("Two-step verification is on for your account."); await refresh(); }
    setBusy(false);
  }

  async function removeFactor(factorId: string) {
    if (!window.confirm("Turn off two-step verification for this account? You’ll use only your usual sign-in next time.")) return;
    const supabase = createClient();
    if (!supabase) return;
    setBusy(true); setError(""); setMessage("");
    const { error: removeError } = await supabase.auth.mfa.unenroll({ factorId });
    if (removeError) setError("Couldn’t remove the authenticator. Try again after refreshing your sign-in.");
    else { setFactors((current) => current.filter((factor) => factor.id !== factorId)); setMessage("Authenticator removed."); }
    setBusy(false);
  }

  return <section className="item-card mfa-card" aria-labelledby="mfa-heading">
    <div className="mfa-card-heading"><span className="mfa-icon"><ShieldCheck size={19}/></span><div><h2 id="mfa-heading">Two-step verification</h2><p>Add a code from an authenticator app when you sign in.</p></div></div>
    {loading ? <p className="mfa-muted">Checking your security settings…</p> : factors.length > 0 ? <div className="mfa-enabled-row"><span className="mfa-status"><Check size={14}/> On</span><span>{factors[0].friendly_name || "Authenticator app"}</span><button className="button button-secondary" disabled={busy} onClick={() => void removeFactor(factors[0].id)}>Turn off</button></div> : setup ? <div className="mfa-setup"><p>Scan this code with an authenticator app, then enter the six-digit code it shows.</p>{/* eslint-disable-next-line @next/next/no-img-element -- QR code is an inline SVG data URI */}
<img className="mfa-qr" src={`data:image/svg+xml;utf-8,${encodeURIComponent(setup.qrCode)}`} alt="QR code for setting up your authenticator"/><details><summary>Can’t scan the code?</summary><p>Enter this setup key in your authenticator app:</p><code>{setup.secret}</code></details><form onSubmit={confirmSetup}><label htmlFor="mfa-setup-code">Six-digit code</label><input id="mfa-setup-code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,8}" maxLength={8} value={code} onChange={(event) => setCode(event.target.value)} placeholder="000000" required/><button className="button button-primary" disabled={busy || code.replace(/\D/g, "").length !== 6}>{busy ? <><LoaderCircle size={15} className="mfa-spin"/>Checking…</> : "Verify and turn on"}</button></form><button className="mfa-cancel" onClick={() => { const id = setup.id; setSetup(null); setCode(""); setError(""); const s = createClient(); if (s) void s.auth.mfa.unenroll({ factorId: id }); }}>Cancel setup</button></div> : <div className="mfa-enable-row"><p>Use an authenticator app to generate a fresh sign-in code. You can turn this on or off here.</p><button className="button button-primary" onClick={() => void beginSetup()} disabled={busy}><Smartphone size={15}/>{busy ? "Starting setup…" : "Set up authenticator"}</button></div>}
    {error && <p className="mfa-message mfa-error" role="alert">{error}</p>}{message && <p className="mfa-message mfa-success" role="status">{message}</p>}
  </section>;
}
