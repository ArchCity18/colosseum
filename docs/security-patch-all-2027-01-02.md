# Security patch-all — 2027-01-02 (preview)

Threat model: automated agent swarms make known-vulnerability deprioritisation
unsafe. This stage closes configuration/gate gaps; it does not claim a live
penetration test.

## 1. CI gates (handover, not live until pasted)
- `docs/ci/ci.yml`: verify + `npm audit --audit-level=high` + named agent
  evals. Concurrency group `ci-verify-*`.
- `docs/ci/db-replay.yml`: migration replay + security smokes, group
  `db-replay-*` (distinct, so the pair cannot cancel each other — the
  2027-01-01 duplicate-workflow failure mode).
- YAML validated locally. `npm audit` could not run here: registry audit
  endpoint returned 403 policy_denied in this environment, so dependency
  findings are **unverified locally**; the CI step is the check.
- Paste order (Archilles): GitHub → `.github/workflows/ci.yml` → edit in
  place, replace all with `docs/ci/ci.yml`. Then Add file →
  `.github/workflows/db-replay.yml` → paste `docs/ci/db-replay.yml`.
  Never create a suffixed copy (e.g. `ci replay.yml`).

## 2. CAPTCHA (implemented, env-gated off) + passkeys (readiness)
- Turnstile widget on sign-in/sign-up/reset only when
  `NEXT_PUBLIC_TURNSTILE_SITE_KEY` is set; token passed as `captchaToken`;
  form fails closed without a token; token reset after every attempt;
  CSP allows only `challenges.cloudflare.com` script/frame/connect.
- Enable order: create Turnstile site (Cloudflare) → set site key in Render
  → deploy → verify widget renders → THEN enable CAPTCHA + secret in
  Supabase Dashboard → Authentication → Bot and Abuse Protection.
  Reversing the order locks out all password auth.
- Passkeys: Supabase passkey support is experimental/beta and needs
  `@supabase/supabase-js` ≥ 2.105; this repo pins 2.89.0, so no passkey
  code is shipped blind. Readiness: settle RP ID/origins on the final
  domain first (changing RP ID invalidates enrolled passkeys), upgrade SDK
  in its own PR, enable Authentication → Passkeys in dashboard, enrolment
  UI in Settings, sign-in button, recovery fallback kept. TOTP MFA already
  exists and stays.

## 3. Red-team sweep (read-only, static)
Confirmed (evidence in repo):
- No service-role key use in `src/`; no `eval`/raw `innerHTML` sinks;
  one `dangerouslySetInnerHTML` in layout (static theme script).
- SECURITY DEFINER RPCs MFA-gated (`mfa_satisfied` in 0026/0027/0030);
  least-privilege grants; sync/idempotency/approval writes RPC-only.
- Uploads: aggregate extraction budget, zip CRC/size/traversal checks,
  photo dimension caps, all pre-charge. Eddy: bound single-use approvals,
  injection framing, deterministic settings, honest refunds.
Potential / unproven (not confirmed exploitable):
- Dashboard layer unverified: Supabase account MFA, Security Advisor,
  leaked-password protection, Auth rate limits, security emails.
- Live RLS/RPC behaviour on production Supabase not pen-tested; PGlite
  replay only. Bearer/MFA/deletion live proof still owed.
- Approval hash unkeyed (tamper-evident + server single-use, accepted).
- Council paraphrase exfiltration cannot be fully guarded.
- Free-tier Gemini ceiling = availability risk under cohort abuse.
- CAPTCHA/passkeys off until manual enablement above.

## Manual clicks (Archilles, in order)
1. Supabase dashboard: account MFA on; Security Advisor clean per project;
   leaked-password protection on; Auth rate limits reviewed; security
   notification emails on.
2. Paste the two workflow files as above; confirm both checks run.
3. cron-job.org: HEAD `https://colosseum-mrle.onrender.com/api/ping`,
   re-enable, confirm execution history success.
4. Turnstile enablement sequence in §2 when ready (before Founding 150).
