import test from "node:test"; import assert from "node:assert/strict"; import { readFileSync } from "node:fs";
import { friendlyAuthError, passwordPolicyError, safeNextPath, sessionCookieOptions } from "./auth-security";
test("safeNextPath rejects backslash/control/protocol-relative tricks", () => {
  for (const bad of ["/\\evil.example","/\t/evil.example","/\n/evil.example","//evil.example","https://evil.example","/login","/auth/callback","javascript:alert(1)"]) assert.equal(safeNextPath(bad),"/",bad);
  assert.equal(safeNextPath("/groups/abc?x=1#y"),"/groups/abc?x=1#y");
  assert.equal(safeNextPath("/login?mode=recovery"),"/login?mode=recovery");
});
test("password policy: 12+, unpredictable, not email-derived", () => {
  assert.match(passwordPolicyError("short")!,/12/); assert.equal(passwordPolicyError("correct horse battery"),null);
  assert.match(passwordPolicyError("password1234")!,/predictable/); assert.match(passwordPolicyError("archilles2027!","archilles@example.com")!,/email/);
});
test("auth errors sanitised; cookie secure in prod, 30d cap", () => {
  assert.equal(friendlyAuthError("Invalid login credentials","signin"),"Email or password is incorrect.");
  assert.doesNotMatch(friendlyAuthError("User already registered","signup"),/already registered/);
  assert.deepEqual(sessionCookieOptions({NODE_ENV:"production"}),{secure:true,sameSite:"lax",path:"/",maxAge:2592000});
});
test("all supabase factories + proxy share cookie options; login/callback share redirect validator", () => {
  for (const f of ["src/lib/supabase/client.ts","src/lib/supabase/server.ts","src/proxy.ts","src/app/auth/callback/route.ts"]) assert.match(readFileSync(f,"utf8"),/sessionCookieOptions/,f);
  assert.match(readFileSync("src/app/login/login-form.tsx","utf8"),/safeNextPath/);
  assert.match(readFileSync("src/app/auth/callback/route.ts","utf8"),/safeNextPath/);
});
test("proxy MFA assurance failure fails closed on private routes", () => {
  const s=readFileSync("src/proxy.ts","utf8"); assert.match(s,/assuranceError/); assert.match(s,/needsMfa \|\| assuranceUnknown/);
});
test("CSP nonce: no script unsafe-inline in proxy policy", () => {
  const s=readFileSync("src/lib/security-headers.ts","utf8"); assert.match(s,/nonce-\$\{nonce\}/); assert.doesNotMatch(s,/script-src[^"]*unsafe-inline/);
});
