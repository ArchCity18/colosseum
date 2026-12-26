import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import {
  bearerTokenNeedsMfa,
  getApiAuthMode,
  isAllowedApiOrigin,
  parseAuthorizationHeader,
  requestBearerNeedsMfa,
} from "./api-auth";
import { createClient } from "./supabase/server";

function jwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.signature`;
}

const token = jwt({ sub: "user-1", aal: "aal1" });

function request(headers: Record<string, string>) {
  return {
    headers: new Headers(headers),
    nextUrl: new URL("https://colosseum.example/api/assistant"),
  };
}

describe("parseAuthorizationHeader", () => {
  test("absent header means cookie auth", () => {
    assert.deepEqual(parseAuthorizationHeader(null), { kind: "none" });
    assert.deepEqual(parseAuthorizationHeader(undefined), { kind: "none" });
    assert.equal(getApiAuthMode(new Headers()), "cookie");
  });

  test("accepts a JWT-shaped bearer token, scheme case-insensitively", () => {
    assert.deepEqual(parseAuthorizationHeader(`Bearer ${token}`), {
      kind: "bearer",
      token,
    });
    assert.deepEqual(parseAuthorizationHeader(`bearer  ${token} `), {
      kind: "bearer",
      token,
    });
    assert.equal(
      getApiAuthMode(new Headers({ authorization: `Bearer ${token}` })),
      "bearer",
    );
  });

  test("rejects other schemes and malformed values as invalid, not cookie", () => {
    for (const value of [
      "Basic dXNlcjpwYXNz",
      "Bearer",
      "Bearer ",
      "",
      "Bearer not-a-jwt",
      `Bearer ${token} extra`,
      "Bearer a.b",
      "Bearer a.b.c.d",
      "Bearer a$.b.c",
      token,
    ]) {
      assert.equal(
        parseAuthorizationHeader(value).kind,
        "invalid",
        JSON.stringify(value),
      );
      assert.equal(
        getApiAuthMode(new Headers({ authorization: value })),
        "invalid-bearer",
        JSON.stringify(value),
      );
    }
  });

  test("rejects oversized tokens", () => {
    const huge = `Bearer ${"a".repeat(9000)}.b.c`;
    assert.deepEqual(parseAuthorizationHeader(huge), {
      kind: "invalid",
      reason: "too-large",
    });
  });
});

describe("isAllowedApiOrigin (CSRF)", () => {
  test("cookie requests keep the same-origin check", () => {
    assert.equal(
      isAllowedApiOrigin(request({ origin: "https://colosseum.example" })),
      true,
    );
    assert.equal(
      isAllowedApiOrigin(request({ origin: "https://attacker.example" })),
      false,
    );
    assert.equal(isAllowedApiOrigin(request({})), false);
  });

  test("well-formed bearer requests need no Origin (non-ambient credential)", () => {
    assert.equal(
      isAllowedApiOrigin(request({ authorization: `Bearer ${token}` })),
      true,
    );
    assert.equal(
      isAllowedApiOrigin(
        request({
          authorization: `Bearer ${token}`,
          origin: "https://attacker.example",
        }),
      ),
      true,
    );
  });

  test("invalid bearer headers get no CSRF exemption", () => {
    assert.equal(
      isAllowedApiOrigin(
        request({
          authorization: "Bearer garbage",
          origin: "https://attacker.example",
        }),
      ),
      false,
    );
    assert.equal(
      isAllowedApiOrigin(request({ authorization: "Bearer garbage" })),
      false,
    );
  });
});

describe("bearer MFA gate", () => {
  const verified = [{ status: "verified" }];
  const unverified = [{ status: "unverified" }];

  test("aal1 token + verified factor needs MFA", () => {
    assert.equal(bearerTokenNeedsMfa(token, verified), true);
  });

  test("aal2 token + verified factor passes", () => {
    assert.equal(bearerTokenNeedsMfa(jwt({ aal: "aal2" }), verified), false);
  });

  test("no verified factor passes regardless of aal", () => {
    assert.equal(bearerTokenNeedsMfa(token, unverified), false);
    assert.equal(bearerTokenNeedsMfa(token, []), false);
    assert.equal(bearerTokenNeedsMfa(token, undefined), false);
  });

  test("missing aal claim fails closed when a factor is verified", () => {
    assert.equal(bearerTokenNeedsMfa(jwt({ sub: "u" }), verified), true);
    assert.equal(bearerTokenNeedsMfa("a.b.c", verified), true);
  });

  test("cookie requests are left to the proxy gate", () => {
    assert.equal(
      requestBearerNeedsMfa(request({}), { factors: verified }),
      false,
    );
    assert.equal(
      requestBearerNeedsMfa(request({ authorization: `Bearer ${token}` }), {
        factors: verified,
      }),
      true,
    );
    assert.equal(
      requestBearerNeedsMfa(
        request({ authorization: `Bearer ${jwt({ aal: "aal2" })}` }),
        { factors: verified },
      ),
      false,
    );
  });
});

describe("createClient bearer selection", () => {
  const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const originalKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  afterEach(() => {
    if (originalUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;
    if (originalKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = originalKey;
  });

  test("bearer request builds a client without touching cookies", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
    // Outside a Next request scope cookies() would throw; a bearer client
    // must not read cookies at all.
    const client = await createClient(request({ authorization: `Bearer ${token}` }));
    assert.ok(client);
    assert.equal(typeof client.auth.getUser, "function");
  });

  test("invalid bearer still builds a (fail-closed) bearer client", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
    const client = await createClient(
      request({ authorization: "Bearer garbage", cookie: "sb-session=abc" }),
    );
    assert.ok(client);
  });

  test("missing Supabase config returns null for bearer requests", async () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    assert.equal(
      await createClient(request({ authorization: `Bearer ${token}` })),
      null,
    );
  });
});
