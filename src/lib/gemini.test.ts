import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { geminiModelChain, isModelFallbackError, withModelFallback } from "./gemini";

describe("gemini model fallback", () => {
  test("defaults to flash-lite primary and fallback", () => {
    assert.deepEqual(geminiModelChain({}), ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]);
  });

  test("honours env overrides and dedupes", () => {
    assert.deepEqual(
      geminiModelChain({ GEMINI_MODEL: "custom-a", GEMINI_FALLBACK_MODEL: "custom-b" }),
      ["custom-a", "custom-b"]
    );
    assert.deepEqual(geminiModelChain({ GEMINI_MODEL: "same", GEMINI_FALLBACK_MODEL: "same" }), ["same"]);
  });

  test("only quota/availability errors fall back", () => {
    assert.equal(isModelFallbackError({ status: 429 }), true);
    assert.equal(isModelFallbackError({ status: 503 }), true);
    assert.equal(isModelFallbackError({ status: 404 }), true);
    assert.equal(isModelFallbackError({ status: 400 }), false);
    assert.equal(isModelFallbackError({ status: 401 }), false);
    assert.equal(isModelFallbackError(new Error("boom")), false);
  });

  test("retries on the fallback model after a 429", async () => {
    const tried: string[] = [];
    const result = await withModelFallback(async (model) => {
      tried.push(model);
      if (tried.length === 1) throw Object.assign(new Error("quota"), { status: 429 });
      return "ok";
    });
    assert.equal(result, "ok");
    assert.deepEqual(tried, ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]);
  });

  test("does not retry auth errors", async () => {
    let calls = 0;
    await assert.rejects(
      withModelFallback(async () => {
        calls += 1;
        throw Object.assign(new Error("bad key"), { status: 401 });
      })
    );
    assert.equal(calls, 1);
  });
});

describe("pinned model chain", () => {
  test("explicit single-model chain never switches on 429", async () => {
    const tried: string[] = [];
    await assert.rejects(withModelFallback(async (model) => {
      tried.push(model);
      throw Object.assign(new Error("quota"), { status: 429 });
    }, undefined, ["gemini-3.5-flash-lite"]));
    assert.deepEqual(tried, ["gemini-3.5-flash-lite"]);
  });
});
