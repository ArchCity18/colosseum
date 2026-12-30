---
name: application-security
description: OWASP, threat modelling, authn/authz, XSS/CSRF, validation, rate limiting, sessions and secrets for Colosseum. Use for security reviews and any trust-boundary change.
---

# Application Security — Colosseum

## Assets and boundaries
- Real student data: documents, canonical markdown, grades, transcripts, chat history, group messages. Privacy promise: documents/photos/grades/transcripts go to Gemini only, never Groq/Qwen/DeepSeek; council reads markdown text only with per-photo consent. Typed assistant text can reach Groq fallback — the UI warns against typing grades.
- Credits are money-like: assistant 40/hr, document 12/hr, transcript 8/hr; costs study set 1, chapter 2, council 3, Eddy run 2. Charge atomically, refund to match delivery.

## Rules
1. Threat-model each feature: who is the attacker (other student, anon, stolen aal1 session, malicious document, prompt injection), what do they gain, which layer stops them?
2. Authorisation on the server/database for every object, every time; UI hiding is not a control. IDOR-test every id parameter.
3. XSS: model/document output is untrusted; safe renderer only, CSP in next.config.ts stays strict, no inline script beyond the theme pre-paint.
4. CSRF/origin: state-changing routes check origin; bearer routes fail closed; cookies SameSite + httpOnly via Supabase SSR.
5. Input validation: magic bytes + MIME + extension for files, size caps on actual bytes read, XML entity-safe parsing, zip-bomb guards before inflating.
6. Rate limiting at the database (credits, group creation 10/24h, messages 30/60s, storage quotas), not only in app code an attacker can bypass via direct RPC.
7. Secrets: never ask Archilles to paste keys; env vars named, values never logged; observability logs carry no user content; Sentry envelope is PII-free by construction.
8. Errors: honest but not leaky — distinct states for not-found, not-member, load-failed, provider-limit, account-limit; no stack traces or SQL to clients.
9. Destructive actions need typed confirmation + recent sign-in (account deletion pattern).

## Verify
Security regression tests pin boundaries (route source pins for provider routing, SQL pins for MFA). A copy promise without a test drifts.
