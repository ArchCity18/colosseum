import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { getConfiguredAppOrigin, isAllowedRequestOrigin, PRODUCTION_APP_ORIGIN } from "./app-origin";

const original = process.env.NEXT_PUBLIC_APP_URL;
afterEach(() => {
  if (original === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
  else process.env.NEXT_PUBLIC_APP_URL = original;
});

describe("app origin", () => {
  test("falls back to the production origin", () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    assert.equal(getConfiguredAppOrigin(), PRODUCTION_APP_ORIGIN);
  });

  test("uses a configured custom domain", () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://study.example.edu/some/path";
    assert.equal(getConfiguredAppOrigin(), "https://study.example.edu");
  });

  test("rejects insecure or malformed configured origins", () => {
    process.env.NEXT_PUBLIC_APP_URL = "http://evil.example.edu";
    assert.equal(getConfiguredAppOrigin(), PRODUCTION_APP_ORIGIN);
    process.env.NEXT_PUBLIC_APP_URL = "not a url";
    assert.equal(getConfiguredAppOrigin(), PRODUCTION_APP_ORIGIN);
  });

  test("allows only the request origin or configured origin", () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://study.example.edu";
    const request = (origin: string | null) => ({
      headers: new Headers(origin ? { origin } : {}),
      nextUrl: new URL("https://internal-host.example/api/assistant"),
    });
    assert.equal(isAllowedRequestOrigin(request("https://study.example.edu")), true);
    assert.equal(isAllowedRequestOrigin(request("https://internal-host.example")), true);
    assert.equal(isAllowedRequestOrigin(request("https://attacker.example")), false);
    assert.equal(isAllowedRequestOrigin(request(null)), false);
  });
});
