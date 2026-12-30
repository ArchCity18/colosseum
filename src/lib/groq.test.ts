import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { askGroq, buildGroqRequest, parseGroqAnswer } from "./groq";

describe("groq fallback", () => {
  test("builds an OpenAI-compatible request with mapped roles", () => {
    const body = buildGroqRequest(
      [
        { role: "user", content: "What is mitosis?" },
        { role: "model", content: "Cell division." },
        { role: "user", content: "And meiosis?" },
      ],
      "Be a tutor.",
      "openai/gpt-oss-120b"
    );
    assert.equal(body.model, "openai/gpt-oss-120b");
    assert.deepEqual(
      body.messages.map((message) => message.role),
      ["system", "user", "assistant", "user"]
    );
  });

  test("parses answers and rejects malformed payloads", () => {
    assert.equal(parseGroqAnswer({ choices: [{ message: { content: "  Hello  " } }] }), "Hello");
    assert.equal(parseGroqAnswer({ choices: [] }), null);
    assert.equal(parseGroqAnswer(null), null);
    assert.equal(parseGroqAnswer({ choices: [{ message: { content: "   " } }] }), null);
  });

  test("askGroq sends the key and returns the answer", async () => {
    let seenAuth = "";
    const answer = await askGroq({
      apiKey: "test-key",
      messages: [{ role: "user", content: "Hi" }],
      systemInstruction: "Be a tutor.",
      fetchImpl: async (_url, init) => {
        seenAuth = String((init?.headers as Record<string, string>).Authorization);
        return new Response(JSON.stringify({ choices: [{ message: { content: "Hello!" } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    assert.equal(answer, "Hello!");
    assert.equal(seenAuth, "Bearer test-key");
  });

  test("askGroq surfaces provider status on failure", async () => {
    await assert.rejects(
      askGroq({
        apiKey: "test-key",
        messages: [{ role: "user", content: "Hi" }],
        systemInstruction: "Be a tutor.",
        fetchImpl: async () => new Response("rate limited", { status: 429 }),
      }),
      (error: unknown) => (error as { status?: number }).status === 429
    );
  });

  test("askGroq propagates the route abort signal to fetch", async () => {
    const controller = new AbortController();
    let fetchSignal: AbortSignal | undefined;
    const pending = askGroq({
      apiKey: "test-key",
      messages: [{ role: "user", content: "Hi" }],
      systemInstruction: "Be a tutor.",
      signal: controller.signal,
      fetchImpl: (_url, init) => new Promise<Response>((_resolve, reject) => {
        fetchSignal = init?.signal ?? undefined;
        fetchSignal?.addEventListener("abort", () => reject(fetchSignal?.reason), { once: true });
      }),
    });
    controller.abort();
    await assert.rejects(pending);
    assert.equal(fetchSignal?.aborted, true);
  });
});
