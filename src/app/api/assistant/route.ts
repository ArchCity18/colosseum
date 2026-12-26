import { GoogleGenAI } from "@google/genai";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { consumeAiRequest, consumeAiRequestUnits, refundAiRequestUnits } from "@/lib/ai-rate-limit";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { reportServerError } from "@/lib/observability";
import { isModelFallbackError, withModelFallback } from "@/lib/gemini";
import { askGroq } from "@/lib/groq";
import { assistantCodeInstruction, isProgrammeId, type ProgrammeSelection } from "@/lib/programme";
import { COUNCIL_MEMBER_LABELS, DEFAULT_JUDGE_MODEL, runCouncil } from "@/lib/council";
import { assistantModeInstruction, parseAssistantStudyMode, type AssistantStudyMode } from "@/lib/learning";

export const runtime = "nodejs";
const GEMINI_TIMEOUT_MS = 25_000;
const SYSTEM_INSTRUCTION = "You are Colosseum’s study tutor. Help the student understand and practice academic ideas with clear, age-appropriate explanations. Break difficult topics into steps, ask guiding questions when useful, and encourage the student to do their own work. Be supportive and respectful. Do not claim to have seen course files, grades, or school records unless they are included in the current conversation. If unsure, say so.";

const messageSchema = z.object({
  role: z.enum(["user", "model"]),
  content: z.string().trim().min(1).max(30000),
}).superRefine((m, ctx) => {
  if (m.role === "user" && m.content.length > 3000) ctx.addIssue({ code: "custom", message: "Question is too long." });
}).transform((m) => m.role === "model" && m.content.length > 3000
  ? { ...m, content: `${m.content.slice(0, 3000)}… [earlier answer truncated]` }
  : m);

const requestSchema = z.object({
  messages: z.array(messageSchema).min(1).max(12),
  programme: z.object({
    id: z.string().refine(isProgrammeId),
    customLabel: z.string().trim().max(120).optional(),
  }).optional(),
  council: z.boolean().optional().default(false),
  studyMode: z.enum(["normal", "try-first", "explain-back"]).optional().default("normal"),
});

function systemInstructionFor(programme: ProgrammeSelection | null, studyMode: AssistantStudyMode = "normal"): string {
  const parts = [SYSTEM_INSTRUCTION, assistantCodeInstruction(programme), assistantModeInstruction(studyMode)].filter(Boolean);
  return parts.join(" ");
}

async function askGemini(apiKey: string, messages: { role: "user" | "model"; content: string }[], systemInstruction: string): Promise<string> {
  const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: GEMINI_TIMEOUT_MS } });
  const interaction = await withModelFallback((model) => ai.interactions.create({
    model,
    store: false,
    system_instruction: systemInstruction,
    input: messages.map((message) => ({
      type: message.role === "user" ? "user_input" as const : "model_output" as const,
      content: [{ type: "text" as const, text: message.content }],
    })),
  }, { timeout: GEMINI_TIMEOUT_MS, maxRetries: 0 }));
  const answer = interaction.output_text?.trim();
  if (!answer) throw Object.assign(new Error("Gemini returned an empty answer"), { status: 502 });
  return answer;
}

export async function POST(request: NextRequest) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request couldn’t be verified. Refresh and try again." }, { status: 403 });
  }

  const supabase = await createClient(request);
  if (!supabase) return NextResponse.json({ error: "Sign-in service is not configured." }, { status: 503 });

  const { data, error: authError } = await supabase.auth.getUser();
  if (authError || !data.user) {
    return NextResponse.json({ error: "Please sign in again to use the study assistant." }, { status: 401 });
  }

  if (requestBearerNeedsMfa(request, data.user)) {
    return NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 });
  }

  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 64 * 1024) return NextResponse.json({ error: "That conversation is too large. Start a shorter chat." }, { status: 413 });

  const apiKey = process.env.GEMINI_API_KEY;
  const groqApiKey = process.env.GROQ_API_KEY;
  if (!apiKey && !groqApiKey) return NextResponse.json({ error: "The study assistant is not configured yet." }, { status: 503 });

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: "The message wasn’t readable. Please try again." }, { status: 400 });
  }

  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ error: "Send up to 12 short messages, each under 3,000 characters." }, { status: 400 });

  const messages = parsed.data.messages;
  const programme: ProgrammeSelection | null = parsed.data.programme
    ? { id: parsed.data.programme.id as ProgrammeSelection["id"], customLabel: parsed.data.programme.customLabel }
    : null;
  const systemInstruction = systemInstructionFor(programme, parseAssistantStudyMode(parsed.data.studyMode));
  if (messages.at(-1)?.role !== "user" || messages.filter((item) => item.role === "user").length < messages.filter((item) => item.role === "model").length || messages.reduce((sum, item) => sum + item.content.length, 0) > 12000) {
    return NextResponse.json({ error: "Please send a new question with a shorter conversation." }, { status: 400 });
  }

  if (parsed.data.council) {
    // Council needs both providers; refuse clearly rather than silently
    // downgrading to a single model the student did not ask for.
    if (!apiKey || !groqApiKey) {
      return NextResponse.json(
        { error: "AI Council isn't available right now because one of its models isn't configured. Turn AI Council off to ask with a single model." },
        { status: 503 }
      );
    }
    const outcome = await runCouncil({
      askGemini: () => askGemini(apiKey, messages, systemInstruction),
      askGptOss: () => askGroq({ apiKey: groqApiKey, messages, systemInstruction }),
      askQwen: () =>
        askGroq({
          apiKey: groqApiKey,
          messages,
          systemInstruction,
          model: (process.env.GROQ_JUDGE_MODEL?.trim() || process.env.GROQ_TIEBREAKER_MODEL?.trim() || DEFAULT_JUDGE_MODEL),
        }),
      // Qwen is always the judge; Gemini/GPT-OSS only judge if Qwen fails.
      judges: [
        {
          id: "qwen" as const,
          label: COUNCIL_MEMBER_LABELS.qwen,
          call: (prompt: string) =>
            askGroq({
              apiKey: groqApiKey,
              messages: [{ role: "user", content: prompt }],
              systemInstruction: "You are a careful judge comparing study-assistant answers. Return only the requested JSON.",
              model: (process.env.GROQ_JUDGE_MODEL?.trim() || process.env.GROQ_TIEBREAKER_MODEL?.trim() || DEFAULT_JUDGE_MODEL),
              maxCompletionTokens: 4000,
            }),
        },
        {
          id: "gemini" as const,
          label: COUNCIL_MEMBER_LABELS.gemini,
          call: (prompt: string) =>
            askGemini(
              apiKey,
              [{ role: "user", content: prompt }],
              "You are a careful judge comparing study-assistant answers. Return only the requested JSON."
            ),
        },
        {
          id: "gpt-oss" as const,
          label: COUNCIL_MEMBER_LABELS["gpt-oss"],
          call: (prompt: string) =>
            askGroq({
              apiKey: groqApiKey,
              messages: [{ role: "user", content: prompt }],
              systemInstruction: "You are a careful judge comparing study-assistant answers. Return only the requested JSON.",
              maxCompletionTokens: 4000,
            }),
        },
      ],
      consumeCredits: (units: number) => consumeAiRequestUnits(supabase, "assistant", units),
      refundCredits: (units: number, reservationId: string | null) =>
        refundAiRequestUnits(supabase, "assistant", units, reservationId),
      messages,
      systemInstruction,
    });
    if (outcome.kind === "limited") {
      return NextResponse.json({ error: "You’ve reached the study assistant’s hourly limit. Please try again later." }, { status: 429 });
    }
    if (outcome.kind === "unavailable") {
      return NextResponse.json({ error: "The assistant is temporarily unavailable. Please try again shortly." }, { status: 503 });
    }
    if (outcome.kind === "all-members-failed") {
      void reportServerError("assistant.council_failed", null, { route: "/api/assistant", errors: outcome.errors.length });
      return NextResponse.json({ error: "The AI Council couldn’t reply right now. Please try again in a moment, or turn AI Council off." }, { status: 502 });
    }
    return NextResponse.json(outcome.result, { headers: { "Cache-Control": "private, no-store" } });
  }

  const limit = await consumeAiRequest(supabase, "assistant");
  if (limit === "unavailable") return NextResponse.json({ error: "The assistant is temporarily unavailable. Please try again shortly." }, { status: 503 });
  if (limit === "limited") return NextResponse.json({ error: "You’ve reached the study assistant’s hourly limit. Please try again later." }, { status: 429 });

  try {
    if (!apiKey) throw Object.assign(new Error("Gemini is not configured"), { status: 503 });
    const answer = await askGemini(apiKey, messages, systemInstruction);
    return NextResponse.json({ answer }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    // Invisible provider switch: Gemini quota/availability failures retry on
    // Groq's free tier when a key is configured. Students see one assistant.
    if (groqApiKey && isModelFallbackError(error)) {
      try {
        const answer = await askGroq({ apiKey: groqApiKey, messages, systemInstruction });
        return NextResponse.json({ answer }, { headers: { "Cache-Control": "private, no-store" } });
      } catch (groqError) {
        void reportServerError("assistant.groq_fallback_failed", groqError, { route: "/api/assistant" });
      }
    }
    const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : null;
    void reportServerError("assistant.failed", error, { route: "/api/assistant", status });
    if (status === 429) {
      return NextResponse.json({ error: "The assistant has reached a temporary usage limit. Wait a little, then try again." }, { status: 429 });
    }
    if (status === 503) {
      return NextResponse.json({ error: "Gemini is busy right now. Please try your question again in a minute." }, { status: 503 });
    }
    if (status === 401 || status === 403) {
      return NextResponse.json({ error: "The assistant’s Gemini key needs attention. Please contact the workspace owner." }, { status: 503 });
    }
    if (status === 404) {
      return NextResponse.json({ error: "The selected Gemini model is unavailable. Please contact the workspace owner." }, { status: 503 });
    }
    if (status === 504 || error instanceof Error && error.name === "TimeoutError") {
      return NextResponse.json({ error: "That took longer than expected. Please try again." }, { status: 504 });
    }
    return NextResponse.json({ error: "The study assistant couldn’t reply right now. Please try again in a moment." }, { status: 502 });
  }
}
