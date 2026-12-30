import { GoogleGenAI, Type, type Content } from "@google/genai";
import { AGENT_TOOLS, type AgentModel, type AgentTranscriptEntry } from "./agent";
import { withModelFallback } from "./gemini";

/**
 * Gemini tool/function-calling adapter for the agent harness.
 * Gemini only: the snapshot may contain document markdown, which
 * never goes to Groq/Qwen/DeepSeek (route source-pin test).
 */

const TOOL_PARAMETERS: Record<string, Record<string, unknown>> = {
  list_materials: { type: Type.OBJECT, properties: {} },
  due_and_weak: { type: Type.OBJECT, properties: {} },
  search_documents: { type: Type.OBJECT, properties: { query: { type: Type.STRING } }, required: ["query"] },
  propose_exam_plan: { type: Type.OBJECT, properties: { course: { type: Type.STRING }, examDate: { type: Type.STRING } }, required: ["course", "examDate"] },
  create_tasks: { type: Type.OBJECT, properties: { tasks: { type: Type.ARRAY, items: { type: Type.OBJECT, properties: { title: { type: Type.STRING }, course: { type: Type.STRING }, dueAt: { type: Type.STRING } }, required: ["title", "course", "dueAt"] } } }, required: ["tasks"] },
  generate_study_set: { type: Type.OBJECT, properties: { documentPath: { type: Type.STRING } }, required: ["documentPath"] },
  generate_textbook: { type: Type.OBJECT, properties: { documentPath: { type: Type.STRING } }, required: ["documentPath"] },
  council_explain: { type: Type.OBJECT, properties: { topic: { type: Type.STRING } }, required: ["topic"] },
  propose_memory: { type: Type.OBJECT, properties: { kind: { type: Type.STRING }, style: { type: Type.STRING }, course: { type: Type.STRING }, date: { type: Type.STRING }, text: { type: Type.STRING } }, required: ["kind"] },
  start_review: { type: Type.OBJECT, properties: { target: { type: Type.STRING } }, required: ["target"] },
};

function toContents(transcript: AgentTranscriptEntry[]): Content[] {
  const contents: Content[] = [];
  for (const entry of transcript) {
    if (entry.role === "user") contents.push({ role: "user", parts: [{ text: entry.content }] });
    else if (entry.role === "model") contents.push({ role: "model", parts: [{ text: entry.content }] });
    else if (entry.role === "tool-call") {
      contents.push({ role: "model", parts: [{ functionCall: { name: entry.name, args: entry.args } }] });
    } else {
      contents.push({ role: "user", parts: [{ functionResponse: { name: entry.name, response: { output: entry.result as Record<string, unknown> } } }] });
    }
  }
  return contents;
}

export function geminiAgentModel(
  apiKey: string,
  attemptTimeoutMs: () => number = () => 30_000,
): AgentModel {
  return async ({ system, transcript, signal }) => {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { timeout: Math.min(30_000, attemptTimeoutMs()) },
    });
    const response = await withModelFallback((model) => ai.models.generateContent({
      model,
      contents: toContents(transcript),
      config: {
        abortSignal: signal,
        systemInstruction: system,
        tools: [{ functionDeclarations: AGENT_TOOLS.map((tool) => ({
          name: tool.name, description: tool.description,
          parameters: TOOL_PARAMETERS[tool.name] as never,
        })) }],
      },
    }), signal);
    const calls = (response.functionCalls ?? [])
      .filter((call) => call.name)
      .map((call) => ({ name: call.name as string, args: (call.args ?? {}) as Record<string, unknown> }));
    return { text: response.text?.trim() || undefined, toolCalls: calls.length ? calls : undefined };
  };
}
