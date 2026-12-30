/**
 * Groq fallback for the study assistant.
 *
 * Groq's free tier needs no card and carries its own daily quota, so it is
 * a good third safety net after the two Gemini Flash-Lite models. The switch
 * is invisible to students: same endpoint, same response shape. DeepSeek can
 * join this chain later behind the same interface once a paid balance exists.
 */
export type AssistantMessage = { role: "user" | "model"; content: string };

export const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";
const GROQ_TIMEOUT_MS = 30_000;

export function buildGroqRequest(messages: AssistantMessage[], systemInstruction: string, model: string, maxCompletionTokens = 1200) {
  return {
    model,
    messages: [
      { role: "system", content: systemInstruction },
      ...messages.map((message) => ({
        role: message.role === "user" ? "user" : "assistant",
        content: message.content,
      })),
    ],
    max_completion_tokens: maxCompletionTokens,
    temperature: 0.4,
  };
}

export function parseGroqAnswer(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const content = (choices[0] as { message?: { content?: unknown } })?.message?.content;
  return typeof content === "string" && content.trim() ? content.trim() : null;
}

export async function askGroq({
  apiKey,
  messages,
  systemInstruction,
  model = process.env.GROQ_MODEL?.trim() || DEFAULT_GROQ_MODEL,
  maxCompletionTokens,
  fetchImpl = fetch,
  signal,
  timeoutMs = GROQ_TIMEOUT_MS,
}: {
  apiKey: string;
  messages: AssistantMessage[];
  systemInstruction: string;
  model?: string;
  /** Judge verdicts need more room than a normal assistant answer. */
  maxCompletionTokens?: number;
  fetchImpl?: typeof fetch;
  /** Route deadline / client-abort signal, combined with the provider timeout. */
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<string> {
  const response = await fetchImpl("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(buildGroqRequest(messages, systemInstruction, model, maxCompletionTokens)),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw Object.assign(new Error(`Groq request failed with status ${response.status}`), {
      status: response.status,
    });
  }
  const answer = parseGroqAnswer(await response.json());
  if (!answer) throw new Error("Groq returned an empty answer");
  return answer;
}
