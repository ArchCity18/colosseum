import { GoogleGenAI } from "@google/genai";
import type { SupabaseClient } from "@supabase/supabase-js";
import { consumeAiRequestUnits, refundAiRequestUnits, type AiUnitsResult } from "./ai-rate-limit";
import { COUNCIL_MEMBER_LABELS, DEFAULT_JUDGE_MODEL, runCouncil, type CouncilOutcome } from "./council";
import { withModelFallback } from "./gemini";
import { askGroq, type AssistantMessage } from "./groq";

/**
 * Shared server-side assistant answering, used by /api/assistant
 * (text) and /api/assistant/photo (markdown extracted from a photo).
 * Text only crosses this boundary: a photo/PDF never reaches Groq or
 * Qwen — council members reason over markdown text (see
 * document-markdown.ts privacy routing).
 */

export const GEMINI_TIMEOUT_MS = 25_000;

export async function askGeminiText(
  apiKey: string,
  messages: AssistantMessage[],
  systemInstruction: string,
  signal?: AbortSignal,
  timeoutMs: number = GEMINI_TIMEOUT_MS,
): Promise<string> {
  const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: timeoutMs } });
  const interaction = await withModelFallback((model) => ai.interactions.create({
    model,
    store: false,
    system_instruction: systemInstruction,
    input: messages.map((message) => ({
      type: message.role === "user" ? "user_input" as const : "model_output" as const,
      content: [{ type: "text" as const, text: message.content }],
    })),
  }, { timeout: timeoutMs, maxRetries: 0, signal }), signal);
  const answer = interaction.output_text?.trim();
  if (!answer) throw Object.assign(new Error("Gemini returned an empty answer"), { status: 502 });
  return answer;
}

function judgeModel(): string {
  return process.env.GROQ_JUDGE_MODEL?.trim() || process.env.GROQ_TIEBREAKER_MODEL?.trim() || DEFAULT_JUDGE_MODEL;
}

export async function runAssistantCouncil(input: {
  supabase: SupabaseClient;
  geminiApiKey: string;
  groqApiKey: string;
  messages: AssistantMessage[];
  systemInstruction: string;
  /**
   * Photo questions charge the full 3 credits up front (vision is
   * included in the price), so the council's own charge call returns
   * this pre-charge instead of charging again. Refunds still go
   * against the real reservation. Staged-fallback top-ups (units=1)
   * delegate to the real charger.
   */
  precharged?: AiUnitsResult;
  signal?: AbortSignal;
  abortGateCredits?: number;
}): Promise<CouncilOutcome> {
  const { supabase, geminiApiKey: apiKey, groqApiKey, messages, systemInstruction, signal } = input;
  return runCouncil({
    signal,
    abortGateCredits: input.abortGateCredits,
    askGemini: () => askGeminiText(apiKey, messages, systemInstruction, signal),
    askGptOss: () => askGroq({ apiKey: groqApiKey, messages, systemInstruction, signal }),
    askQwen: () => askGroq({ apiKey: groqApiKey, messages, systemInstruction, model: judgeModel(), signal }),
    // Qwen is always the judge; Gemini/GPT-OSS only judge if Qwen fails.
    judges: [
      {
        id: "qwen" as const,
        label: COUNCIL_MEMBER_LABELS.qwen,
        call: (prompt: string) => askGroq({
          apiKey: groqApiKey,
          messages: [{ role: "user", content: prompt }],
          systemInstruction: "You are a careful judge comparing study-assistant answers. Return only the requested JSON.",
          model: judgeModel(),
          maxCompletionTokens: 4000,
          signal,
        }),
      },
      {
        id: "gemini" as const,
        label: COUNCIL_MEMBER_LABELS.gemini,
        call: (prompt: string) => askGeminiText(
          apiKey,
          [{ role: "user", content: prompt }],
          "You are a careful judge comparing study-assistant answers. Return only the requested JSON.",
          signal,
        ),
      },
      {
        id: "gpt-oss" as const,
        label: COUNCIL_MEMBER_LABELS["gpt-oss"],
        call: (prompt: string) => askGroq({
          apiKey: groqApiKey,
          messages: [{ role: "user", content: prompt }],
          systemInstruction: "You are a careful judge comparing study-assistant answers. Return only the requested JSON.",
          maxCompletionTokens: 4000,
          signal,
        }),
      },
    ],
    consumeCredits: (units: number) =>
      input.precharged && units > 1
        ? Promise.resolve(input.precharged)
        : consumeAiRequestUnits(supabase, "assistant", units),
    refundCredits: (units: number, reservationId: string | null) =>
      refundAiRequestUnits(supabase, "assistant", units, reservationId),
    messages,
    systemInstruction,
  });
}
