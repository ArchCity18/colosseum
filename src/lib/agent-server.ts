import { GoogleGenAI, Type, type Content } from "@google/genai";
import { AGENT_TOOLS, type AgentModel, type AgentTranscriptEntry } from "./agent";
import { withModelFallback } from "./gemini";

/**
 * Gemini tool/function-calling adapter for the agent harness.
 * Gemini only: the snapshot may contain document markdown, which
 * never goes to Groq/Qwen/DeepSeek (route source-pin test).
 */

export const TOOL_PARAMETERS: Record<string, Record<string, unknown>> = {
  list_materials: { type: Type.OBJECT, properties: {} },
  due_and_weak: { type: Type.OBJECT, properties: {} },
  search_documents: { type: Type.OBJECT, properties: {
    query: { type: Type.STRING, description: "Concept to find in the student's materials" } },
    required: ["query"] },
  propose_exam_plan: { type: Type.OBJECT, properties: {
    course: { type: Type.STRING, description: "Exact course name from the student's workspace" },
    examDate: { type: Type.STRING, description: "Exam date as YYYY-MM-DD" } },
    required: ["course", "examDate"] },
  create_tasks: { type: Type.OBJECT, properties: { tasks: { type: Type.ARRAY, items: {
    type: Type.OBJECT, properties: {
      title: { type: Type.STRING }, course: { type: Type.STRING },
      dueAt: { type: Type.STRING, description: "ISO date-time the task is due" } },
    required: ["title", "course", "dueAt"] } } }, required: ["tasks"] },
  generate_study_set: { type: Type.OBJECT, properties: {
    documentPath: { type: Type.STRING, description: "Exact document path returned by list_materials" } },
    required: ["documentPath"] },
  generate_textbook: { type: Type.OBJECT, properties: {
    documentPath: { type: Type.STRING, description: "Exact document path returned by list_materials" } },
    required: ["documentPath"] },
  council_explain: { type: Type.OBJECT, properties: {
    topic: { type: Type.STRING, description: "Short topic text only, never document content" } },
    required: ["topic"] },
  propose_memory: { type: Type.OBJECT, properties: {
    kind: { type: Type.STRING, enum: ["style", "exam", "correction"] },
    style: { type: Type.STRING, enum: ["step-by-step", "concise", "examples-first", "socratic"] },
    course: { type: Type.STRING },
    date: { type: Type.STRING, description: "YYYY-MM-DD" },
    text: { type: Type.STRING } }, required: ["kind"] },
  start_review: { type: Type.OBJECT, properties: {
    target: { type: Type.STRING, enum: ["quizzes", "flashcards", "planner"] } },
    required: ["target"] },
};

export function toContents(transcript: AgentTranscriptEntry[]): Content[] {
  // Gemini expects one model turn carrying every functionCall, then
  // one user turn carrying every functionResponse. Emitting them as
  // alternating single-part turns can 400 the second step — a root
  // cause of repeated "failed after 2 steps" live runs.
  const contents: Content[] = [];
  for (const entry of transcript) {
    if (entry.role === "tool-call") {
      const last = contents[contents.length - 1];
      const part = { functionCall: { name: entry.name, args: entry.args },
        ...(entry.thoughtSignature ? { thoughtSignature: entry.thoughtSignature } : {}) };
      if (last?.role === "model" && last.parts?.every((p) => "functionCall" in p || "text" in p)) last.parts.push(part);
      else contents.push({ role: "model", parts: [part] });
    } else if (entry.role === "tool-result") {
      const last = contents[contents.length - 1];
      const part = { functionResponse: { name: entry.name,
        response: { output: entry.result as Record<string, unknown> } } };
      if (last?.role === "user" && last.parts?.every((p) => "functionResponse" in p)) last.parts.push(part);
      else contents.push({ role: "user", parts: [part] });
    } else if (entry.role === "user") {
      contents.push({ role: "user", parts: [{ text: entry.content }] });
    } else {
      contents.push({ role: "model", parts: [{ text: entry.content,
        ...(entry.thoughtSignature ? { thoughtSignature: entry.thoughtSignature } : {}) }] });
    }
  }
  return contents;
}

export function geminiAgentModel(
  apiKey: string,
  attemptTimeoutMs: () => number = () => 30_000,
  /** Observability only: which model each attempt actually used. */
  onModelAttempt?: (model: string) => void,
): AgentModel {
  // Thought signatures are model-family/tier bound. Once a model
  // emits a function call, pin that exact model for later steps;
  // switching on 429 would send its signature to an incompatible
  // model and 400. Pre-tool failures still use the full fallback.
  let pinnedModel: string | undefined;
  return async ({ system, transcript, signal }) => {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { timeout: Math.min(30_000, attemptTimeoutMs()) },
    });
    let usedModel = pinnedModel;
    const response = await withModelFallback((model) => {
      usedModel = model;
      onModelAttempt?.(model);
      return ai.models.generateContent({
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
      });
    }, signal, pinnedModel ? [pinnedModel] : undefined);
    // Preserve Gemini 3 thought signatures exactly on the parts
    // that carried them. response.functionCalls strips them, and
    // omitting the first functionCall signature on the next step
    // is a strict 400 — the live 2-step degraded-mode root cause.
    const parts = response.candidates?.[0]?.content?.parts ?? [];
    const calls = parts.flatMap((part) => part.functionCall?.name ? [{
      name: part.functionCall.name,
      args: (part.functionCall.args ?? {}) as Record<string, unknown>,
      thoughtSignature: part.thoughtSignature,
    }] : []);
    if (calls.length && usedModel) pinnedModel = usedModel;
    const textPart = [...parts].reverse().find((part) => part.text?.trim());
    return {
      text: response.text?.trim() || undefined,
      textThoughtSignature: calls.length ? textPart?.thoughtSignature : undefined,
      toolCalls: calls.length ? calls : undefined,
    };
  };
}
