# Red-team Stage D — auth/session/dashboard (preview)
- Shared `safeNextPath`: backslash/tab/newline/protocol-relative/login/auth
  redirects refused in login + callback (was login-vulnerable).
- Deletion: migration 0032 wrapper enforces MFA + recent-auth 30m
  (JWT amr/last_sign_in_at, fail-closed) + typed confirmation +
  storage-empty in SQL; old RPC revoked from authenticated. API uses
  wrapper; preflight proves 0032 before removing files.
  Manual order: run 0032 in Supabase BEFORE merging (old code calls the
  now-revoked RPC only during deletion; deletion fails closed between
  SQL and merge, nothing else affected). Then smoke deletion preflight
  path on a disposable account if available; never test on main account.
- Cookies: Secure (prod), SameSite=Lax, path=/, 30-day cap in every
  factory (browser/server/proxy/callback). JS-readable remains: browser
  client needs it for realtime/storage/sync; HttpOnly = BFF refactor,
  scoped before Founding 150, not claimed done.
- CSP: per-request nonce + strict-dynamic, script unsafe-inline removed
  (style unsafe-inline remains). Tradeoff: root layout force-dynamic,
  pages no longer static; measure TTFB post-merge.
- Proxy MFA assurance error fails closed on private routes/API.
- Password policy code-side: 12–128, common/repeated/email-derived
  refused on signup + new-password; sign-in unchanged (no lockout of
  existing passwords). Auth errors sanitised, no raw GoTrue echo.
- Dashboard (Archilles, unverified by code): Supabase account MFA,
  Security Advisor, leaked-password protection ON, minimum password
  length 12 to match code, secure password change, Auth rate limits,
  email confirmations, security emails, session timebox review.
  Turnstile sequence unchanged: site key deployed + widget verified
  BEFORE enabling CAPTCHA+secret in Supabase, or password auth locks out.
