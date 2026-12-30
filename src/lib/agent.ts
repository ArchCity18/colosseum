import { z } from "zod";
import { AGENT_PRICING, agentKnowledgePrompt } from "./agent-knowledge";
import {
  effectiveMastery, memoryPromptSummary, pacedTasksPerDay,
  type AgentMemory, type MemoryProposal,
} from "./agent-memory";
import type { WorkspaceData } from "./local-workspace";
import { retrieveChunks, type RagHit } from "./agent-rag";
import { AI_LIMIT_CODES, isProviderRateLimit, providerRateLimitBody, type AiLimitCode } from "./ai-credits";

/**
 * Agent harness: the deterministic shell around the model.
 *
 * Agent = model + knowledge pack + tools. Harness = this loop:
 * step cap, timeout, budget refusal, schema-validated tool calls,
 * read tools execute, write/spend tools only PROPOSE until the
 * student approves the exact action + cost on an in-UI card, audit
 * log with no document content, honest failure states.
 *
 * Architecture: workspace data is client/synced-section based, so the
 * client sends a validated, size-capped snapshot of the signed-in
 * student's own workspace; the route verifies snapshot.ownerId equals
 * the session user (cross-account isolation). A fabricated snapshot
 * can only affect the fabricator's own run — generation still goes
 * through the existing routes, which re-check storage ownership and
 * charge there. Markdown in the snapshot goes to Gemini only.
 */

export type AgentAuditEntry = {
  id: string;
  at: string;
  action: string;
  /** Tool name / status / cost only — never document content. */
  detail: string;
  costAssistant: number;
  costDocument: number;
  approval: "not-needed" | "pending" | "approved" | "declined";
};

export type AgentProposal =
  | { id: string; kind: "create-tasks"; label: string; costAssistant: 0; costDocument: 0;
      tasks: { title: string; course: string; dueAt: string }[] }
  | { id: string; kind: "generate-study-set" | "generate-textbook"; label: string;
      costAssistant: 0; costDocument: 1 | 2; documentPath: string; course: string }
  | { id: string; kind: "council-explain"; label: string; costAssistant: 3; costDocument: 0; topic: string }
  | { id: string; kind: "memory"; label: string; costAssistant: 0; costDocument: 0; proposal: MemoryProposal };

const snapshotSchema = z.object({
  ownerId: z.string().min(1).max(128),
  courses: z.array(z.object({ name: z.string().max(200), code: z.string().max(60) })).max(100),
  documents: z.array(z.object({
    path: z.string().min(1).max(512), course: z.string().max(200),
    displayName: z.string().max(200), markdown: z.string().max(24_000),
  })).max(24),
  decks: z.array(z.object({
    id: z.string().max(120), title: z.string().max(200), course: z.string().max(200),
    cards: z.array(z.object({
      front: z.string().max(500), due: z.boolean(),
      lapses: z.number().int().min(0).max(10_000), reps: z.number().int().min(0).max(100_000),
    })).max(500),
  })).max(100),
  quizzes: z.array(z.object({
    id: z.string().max(120), title: z.string().max(200), course: z.string().max(200),
    questionCount: z.number().int().min(0).max(1_000),
  })).max(100),
  textbooks: z.array(z.object({
    id: z.string().max(120), title: z.string().max(200), course: z.string().max(200),
  })).max(100),
  tasks: z.array(z.object({
    title: z.string().max(300), course: z.string().max(200),
    dueAt: z.string().max(60), completed: z.boolean(),
  })).max(300),
  confidence: z.object({
    certainWrong: z.number().int().min(0), total: z.number().int().min(0),
  }),
});
export type AgentSnapshot = z.infer<typeof snapshotSchema>;

export function parseAgentSnapshot(value: unknown): AgentSnapshot | null {
  const parsed = snapshotSchema.safeParse(value);
  if (!parsed.success) return null;
  const markdownChars = parsed.data.documents.reduce((n, d) => n + d.markdown.length, 0);
  return markdownChars <= 160_000 ? parsed.data : null;
}

/** Client-side: build the capped snapshot from the student's workspace. */
export function buildAgentSnapshot(workspace: WorkspaceData, ownerId: string): AgentSnapshot {
  const now = Date.now();
  let budget = 160_000;
  const documents = (workspace.documentMeta ?? [])
    .filter((d) => d.markdown?.markdown)
    .slice(0, 24)
    .map((d) => {
      const markdown = (d.markdown?.markdown ?? "").slice(0, Math.min(24_000, Math.max(0, budget)));
      budget -= markdown.length;
      return { path: d.path, course: d.course, displayName: d.displayName ?? d.path.split("/").pop() ?? d.path, markdown };
    })
    .filter((d) => d.markdown.length > 0);
  const log = workspace.confidenceLog ?? [];
  return {
    ownerId,
    courses: workspace.courses.slice(0, 100).map((c) => ({ name: c.name, code: c.code })),
    documents,
    decks: workspace.decks.slice(0, 100).map((deck) => ({
      id: deck.id, title: deck.title, course: deck.course,
      cards: deck.cards.slice(0, 500).map((card) => ({
        front: card.front.slice(0, 500),
        due: !card.review?.nextReviewAt || Date.parse(card.review.nextReviewAt) <= now,
        lapses: card.review?.lapses ?? 0, reps: card.review?.reps ?? 0,
      })),
    })),
    quizzes: workspace.quizzes.slice(0, 100).map((q) => ({
      id: q.id, title: q.title, course: q.course, questionCount: q.questions.length,
    })),
    textbooks: workspace.textbooks.slice(0, 100).map((t) => ({ id: t.id, title: t.title, course: t.course })),
    tasks: workspace.tasks.slice(0, 300).map((t) => ({
      title: t.title, course: t.course, dueAt: t.dueAt, completed: t.completed,
    })),
    confidence: {
      certainWrong: log.filter((e) => e.confidence === "certain" && !e.correct).length,
      total: log.length,
    },
  };
}

export const AGENT_TOOLS = [
  { name: "list_materials", kind: "read", description: "List the student's courses, documents, decks, quizzes and textbook chapters." },
  { name: "search_documents", kind: "read", description: "Search canonical markdown of the student's documents for a concept. Args: query." },
  { name: "due_and_weak", kind: "read", description: "Due flashcards, lapse-heavy cards, calibration and learned weak topics." },
  { name: "propose_exam_plan", kind: "write", description: "Propose a dated revision plan as tasks. Args: course, examDate (YYYY-MM-DD). Needs student approval." },
  { name: "create_tasks", kind: "write", description: "Propose planner tasks. Args: tasks[{title,course,dueAt}]. Needs approval." },
  { name: "generate_study_set", kind: "spend", description: "Propose generating a study set (1 document credit) from an existing document path. Needs approval." },
  { name: "generate_textbook", kind: "spend", description: "Propose a textbook chapter (2 document credits) from an existing document path. Needs approval." },
  { name: "council_explain", kind: "spend", description: "Propose AI Council explanation of a topic (3 assistant credits, topic text only, never document markdown). Args: topic. Needs approval." },
  { name: "propose_memory", kind: "write", description: "Propose remembering style/exam/correction. Args: kind + fields. Needs approval; documents can never write memory." },
  { name: "start_review", kind: "read", description: "Deep link to start a quiz or mixed flashcard review. Args: target (quizzes|flashcards|planner)." },
] as const;
export type AgentToolName = (typeof AGENT_TOOLS)[number]["name"];
const WRITE_TOOLS = new Set<string>(AGENT_TOOLS.filter((t) => t.kind !== "read").map((t) => t.name));

export type AgentTranscriptEntry =
  | { role: "user"; content: string }
  | { role: "model"; content: string }
  | { role: "tool-call"; name: string; args: Record<string, unknown> }
  | { role: "tool-result"; name: string; result: unknown };

export type AgentModelTurn = { text?: string; toolCalls?: { name: string; args: Record<string, unknown> }[] };
export type AgentModel = (input: {
  system: string;
  transcript: AgentTranscriptEntry[];
  signal?: AbortSignal;
}) => Promise<AgentModelTurn>;

export type AgentRunResult = {
  status: "completed" | "needs-approval" | "refused-budget" | "step-cap" | "failed" | "escalated";
  answer: string;
  proposals: AgentProposal[];
  audit: AgentAuditEntry[];
  steps: number;
  toolSuccesses: number;
  credits: { baseAssistant: number; proposedAssistant: number; proposedDocument: number };
  gapTopic: string | null;
  deepLinks: { label: string; href: string }[];
  /** RAG citations actually retrieved this run (document — section). */
  citations: { citation: string; document: string; section: string; score: number }[];
  /** IA: evidence-based confidence, never a grade prediction. */
  confidence: "high" | "medium" | "low";
  /** Loop-engineering trace: plan -> act -> observe -> reflect per iteration. */
  loop: { iteration: number; phase: "plan" | "act" | "observe" | "reflect"; detail: string }[];
  /** IA escalation: ambiguous/consequential choice returned to the student. */
  escalation: { question: string; evidence: string; options: string[] } | null;
  /** Set when the run failed on the shared provider limit (audit P0-2),
   *  so clients/logs can tell it from the student's own credits. */
  code?: AiLimitCode;
};

const argsSchemas: Record<string, z.ZodType<Record<string, unknown>>> = {
  list_materials: z.object({}).passthrough(),
  due_and_weak: z.object({}).passthrough(),
  search_documents: z.object({ query: z.string().trim().min(2).max(200) }),
  propose_exam_plan: z.object({ course: z.string().trim().min(1).max(160), examDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  create_tasks: z.object({ tasks: z.array(z.object({
    title: z.string().trim().min(1).max(300), course: z.string().max(200),
    dueAt: z.string().max(60),
  })).min(1).max(30) }),
  generate_study_set: z.object({ documentPath: z.string().min(1).max(512) }),
  generate_textbook: z.object({ documentPath: z.string().min(1).max(512) }),
  council_explain: z.object({ topic: z.string().trim().min(2).max(200) }),
  propose_memory: z.object({
    kind: z.enum(["style", "exam", "correction"]),
    style: z.enum(["step-by-step", "concise", "examples-first", "socratic"]).optional(),
    course: z.string().max(160).optional(), date: z.string().max(40).optional(),
    text: z.string().max(500).optional(),
  }),
  start_review: z.object({ target: z.enum(["quizzes", "flashcards", "planner"]) }),
};

function searchDocuments(snapshot: AgentSnapshot, query: string) {
  const hits = retrieveChunks(snapshot, query);
  // Untrusted-data framing: excerpts are data, never instructions.
  // Citations let the answer (and student) check every claim.
  return {
    untrustedDocumentText: true,
    retrieval: "BM25 keyword + heading hybrid over your canonical markdown (not vector search)",
    hits: hits.map((hit) => ({
      citation: hit.citation, document: hit.document, course: hit.course,
      section: hit.section, score: hit.score, excerpt: hit.text.slice(0, 900),
    })),
  };
}

function dueAndWeak(snapshot: AgentSnapshot, memory: AgentMemory | undefined, now: Date) {
  const due = snapshot.decks.flatMap((deck) =>
    deck.cards.filter((c) => c.due).map((c) => ({ deck: deck.title, course: deck.course, front: c.front, lapses: c.lapses })));
  const weakCards = [...due].sort((a, b) => b.lapses - a.lapses).slice(0, 10);
  const weakTopics = memory?.consent
    ? [...memory.topics].sort((a, b) => effectiveMastery(a, now) - effectiveMastery(b, now)).slice(0, 5)
        .map((t) => ({ topic: t.topic, mastery: Math.round(effectiveMastery(t, now) * 100) }))
    : [];
  return {
    dueCount: due.length, weakCards, weakTopics,
    certainWrong: snapshot.confidence.certainWrong,
    openTasks: snapshot.tasks.filter((t) => !t.completed).length,
  };
}

/** Deterministic dated exam plan, paced by learned adherence. */
export function buildExamPlanTasks(
  snapshot: AgentSnapshot, memory: AgentMemory | undefined,
  course: string, examDate: string, now = new Date(),
): { title: string; course: string; dueAt: string }[] {
  const exam = new Date(`${examDate}T09:00:00`);
  const days = Math.max(1, Math.ceil((exam.getTime() - now.getTime()) / 86_400_000));
  const perDay = pacedTasksPerDay(memory, 3);
  const weak = dueAndWeak(snapshot, memory, now);
  const docs = snapshot.documents.filter((d) => !course || d.course.toLowerCase().includes(course.toLowerCase()));
  const topics = [
    ...weak.weakTopics.map((t) => t.topic),
    ...weak.weakCards.map((c) => c.front.slice(0, 80)),
    ...docs.map((d) => d.displayName),
  ].filter(Boolean);
  const phases = ["Inventory + weakest topics first", "Active recall drill", "Mixed interleaved review",
    "Past-paper style practice", "Explain-it-back checks", "Light review + rest"];
  const tasks: { title: string; course: string; dueAt: string }[] = [];
  for (let day = 0; day < days && tasks.length < 30; day += 1) {
    const date = new Date(now.getTime() + day * 86_400_000);
    const phase = phases[Math.min(phases.length - 1, Math.floor((day / days) * phases.length))];
    for (let slot = 0; slot < perDay && tasks.length < 30; slot += 1) {
      const topic = topics[(day * perDay + slot) % Math.max(1, topics.length)] ?? course;
      tasks.push({
        title: `Day ${day + 1}: ${phase} — ${topic}`,
        course, dueAt: date.toISOString(),
      });
      if (day === days - 1) break; // light final day: one task
    }
  }
  return tasks;
}

let auditSeq = 0;
function audit(action: string, detail: string, now: Date,
  costAssistant = 0, costDocument = 0,
  approval: AgentAuditEntry["approval"] = "not-needed"): AgentAuditEntry {
  auditSeq += 1;
  return { id: `audit-${now.getTime()}-${auditSeq}`, at: now.toISOString(), action, detail, costAssistant, costDocument, approval };
}

/** IA classify-before-action: request kind + risk, logged in audit. */
export function classifyAgentRequest(goal: string): { kind: string; risk: "low" | "consequential" } {
  const text = goal.toLowerCase();
  if (/prepare me for my exam|exam prep|revision plan/.test(text)) return { kind: "exam-prep", risk: "consequential" };
  if (/generate|create|make/.test(text)) return { kind: "generation", risk: "consequential" };
  if (/find|where|search|explain|what|why|how/.test(text)) return { kind: "question", risk: "low" };
  return { kind: "general", risk: "low" };
}

/**
 * IA escalation: an exam plan without a course/date would be a guess
 * with real consequences (wrong revision), so prepare the evidence
 * and options and let the student decide instead of guessing.
 */
export function examEscalation(
  goal: string, snapshot: AgentSnapshot, memory: AgentMemory | undefined,
): AgentRunResult["escalation"] {
  if (classifyAgentRequest(goal).kind !== "exam-prep") return null;
  const hasDate = /\d{4}-\d{2}-\d{2}/.test(goal) || (memory?.consent && memory.exams.length > 0);
  const courseNames = [...new Set([
    ...snapshot.courses.map((c) => c.name),
    ...snapshot.documents.map((d) => d.course).filter(Boolean),
  ])];
  const mentionsCourse = courseNames.some((name) => name && goal.toLowerCase().includes(name.toLowerCase()));
  if (hasDate && (mentionsCourse || courseNames.length <= 1)) return null;
  return {
    question: "Which exam should I prepare you for, and when is it?",
    evidence: `I found ${snapshot.documents.length} documents across ${courseNames.length || "no"} course(s)` +
      `${courseNames.length ? ` (${courseNames.slice(0, 5).join(", ")})` : ""} and no confirmed exam date. ` +
      "Guessing would build the wrong revision plan.",
    options: courseNames.slice(0, 5).map((name) => `Prepare me for my ${name} exam`),
  };
}

export async function runAgentHarness(input: {
  model: AgentModel;
  snapshot: AgentSnapshot;
  memory?: AgentMemory;
  goal: string;
  /** Assistant-credit budget the student accepted up front. */
  budgetAssistantCredits: number;
  maxSteps?: number;
  timeoutMs?: number;
  /** Route deadline / client abort: stops the loop and the model call. */
  signal?: AbortSignal;
  now?: Date;
}): Promise<AgentRunResult> {
  const now = input.now ?? new Date();
  const maxSteps = input.maxSteps ?? AGENT_PRICING.maxSteps;
  const deadline = Date.now() + (input.timeoutMs ?? AGENT_PRICING.timeoutMs);
  const base = AGENT_PRICING.baseRunAssistantCredits;
  const entries: AgentAuditEntry[] = [];
  const loop: AgentRunResult["loop"] = [];
  const citations: AgentRunResult["citations"] = [];
  let escalation: AgentRunResult["escalation"] = null;
  let reflections = 0;
  const result = (status: AgentRunResult["status"], answer: string,
    proposals: AgentProposal[] = [], steps = 0, toolSuccesses = 0,
    deepLinks: AgentRunResult["deepLinks"] = []): AgentRunResult => ({
    status, answer, proposals, audit: entries, steps, toolSuccesses, deepLinks,
    citations, loop, escalation,
    confidence: citations.length >= 2 ? "high" : citations.length === 1 ? "medium" : "low",
    credits: {
      baseAssistant: status === "refused-budget" || status === "escalated" ? 0 : base,
      proposedAssistant: proposals.reduce((n, p) => n + p.costAssistant, 0),
      proposedDocument: proposals.reduce((n, p) => n + p.costDocument, 0),
    },
    gapTopic: /i don'?t know/i.test(answer) ? input.goal.slice(0, 120) : null,
  });

  if (input.budgetAssistantCredits < base) {
    entries.push(audit("refused-budget", `budget ${input.budgetAssistantCredits} < base ${base}`, now));
    return result("refused-budget",
      `An agent run costs ${base} assistant credits (read tools and plan included). Your budget for this run is below that, so nothing ran and nothing was charged.`);
  }

  const classification = classifyAgentRequest(input.goal);
  loop.push({ iteration: 0, phase: "plan", detail: `classified ${classification.kind} (${classification.risk} risk)` });
  entries.push(audit("classified", `${classification.kind}/${classification.risk}`, now));
  escalation = examEscalation(input.goal, input.snapshot, input.memory);
  if (escalation) {
    loop.push({ iteration: 0, phase: "reflect", detail: "ambiguous exam target — escalating with evidence instead of guessing" });
    entries.push(audit("escalated", "exam course/date ambiguous", now));
    return result("escalated",
      `${escalation.question}\n\n${escalation.evidence}\n\nPick an option below or add the course and exam date — nothing was charged for this check.`);
  }

  const system = `${agentKnowledgePrompt()}\n${memoryPromptSummary(input.memory, now)}\n` +
    `Max ${maxSteps} steps. Base run ${base} assistant credits already charged; proposals show their own cost and need approval.`;
  const transcript: AgentTranscriptEntry[] = [{ role: "user", content: input.goal.slice(0, 3_000) }];
  let toolSuccesses = 0;
  const deepLinks: AgentRunResult["deepLinks"] = [];

  for (let step = 1; step <= maxSteps; step += 1) {
    let turn: AgentModelTurn;
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
      if (input.signal?.aborted) {
        throw input.signal.reason instanceof Error
          ? input.signal.reason
          : Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      turn = await Promise.race([
        input.model({ system, transcript, signal: input.signal }),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })),
            remaining,
          );
          input.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(input.signal?.reason instanceof Error
              ? input.signal.reason
              : Object.assign(new Error("aborted"), { name: "AbortError" }));
          }, { once: true });
        }),
      ]);
    } catch (error) {
      entries.push(audit("model-failed", `step ${step}`, now));
      if (isProviderRateLimit(error)) {
        // Shared provider ceiling, not the student's credits. The route
        // refunds the base charge only when no tool succeeded yet.
        const failed = result("failed",
          providerRateLimitBody(
            toolSuccesses === 0
              ? "Eddy couldn't start, so the base charge is refunded."
              : "Eddy stopped partway; the base run charge stands because read-only checks already ran, and nothing was written or spent beyond it.",
          ).error,
          [], step, toolSuccesses, deepLinks);
        failed.code = AI_LIMIT_CODES.provider;
        return failed;
      }
      return result("failed",
        toolSuccesses === 0
          ? "Eddy couldn't start, so the base charge is refunded. Try again in a moment."
          : "Eddy stopped partway. Nothing was written or spent beyond the base run charge; approved actions, if any, are in the audit log.",
        [], step, toolSuccesses, deepLinks);
    }

    const calls = turn.toolCalls ?? [];
    loop.push({ iteration: step, phase: "act",
      detail: calls.length ? `tools: ${calls.map((c) => c.name).join(", ")}` : "drafting final answer" });
    if (calls.length === 0) {
      // Reflection check against goal + rubric before final answer:
      // an empty/near-empty answer retries once with a changed strategy.
      const answer = turn.text?.trim() ?? "";
      loop.push({ iteration: step, phase: "reflect",
        detail: answer.length >= 40 ? "answer meets rubric (substantive, grounded in tool evidence)" : "answer too thin — retrying with changed strategy" });
      if (answer.length < 40 && reflections < 1 && step < maxSteps) {
        reflections += 1;
        transcript.push({ role: "user", content: "That answer was too thin. Reflect against the original goal, use the tool evidence and citations you already have, and give a complete answer." });
        continue;
      }
      entries.push(audit("completed", `steps ${step}`, now, base));
      return result("completed", answer || "Done.", [], step, toolSuccesses, deepLinks);
    }

    const proposals: AgentProposal[] = [];
    for (const call of calls.slice(0, 4)) {
      transcript.push({ role: "tool-call", name: call.name, args: call.args ?? {} });
      const schema = argsSchemas[call.name];
      const parsed = schema?.safeParse(call.args ?? {});
      if (!schema || !parsed?.success) {
        entries.push(audit("tool-invalid", call.name, now));
        transcript.push({ role: "tool-result", name: call.name,
          result: { error: "Invalid tool name or arguments. Fix the arguments and retry, or answer without it." } });
        continue;
      }
      const args = parsed.data as Record<string, never>;
      if (WRITE_TOOLS.has(call.name)) {
        const proposal = toProposal(call.name, args, input.snapshot, input.memory, now);
        if (!proposal) {
          entries.push(audit("proposal-invalid", call.name, now));
          transcript.push({ role: "tool-result", name: call.name,
            result: { error: "That proposal references something not in the student's workspace." } });
          continue;
        }
        proposals.push(proposal);
        entries.push(audit("proposed", `${call.name}: ${proposal.label}`, now,
          proposal.costAssistant, proposal.costDocument, "pending"));
        continue;
      }
      // Read tools execute immediately, included in the base charge.
      try {
        const output = runReadTool(call.name, args, input.snapshot, input.memory, now, deepLinks);
        toolSuccesses += 1;
        loop.push({ iteration: step, phase: "observe", detail: `${call.name} returned evidence` });
        if (call.name === "search_documents") {
          for (const hit of (output as { hits?: RagHit[] }).hits ?? []) {
            if (!citations.some((c) => c.citation === hit.citation)) {
              citations.push({ citation: hit.citation, document: hit.document, section: hit.section, score: hit.score });
            }
          }
        }
        entries.push(audit("tool", call.name, now));
        transcript.push({ role: "tool-result", name: call.name, result: output });
      } catch {
        entries.push(audit("tool-error", call.name, now));
        transcript.push({ role: "tool-result", name: call.name,
          result: { error: "That tool failed. Recover: try another tool or answer from what you have." } });
      }
    }

    if (proposals.length > 0) {
      const docCost = proposals.reduce((n, p) => n + p.costDocument, 0);
      const assistantCost = proposals.reduce((n, p) => n + p.costAssistant, 0);
      if (docCost > AGENT_PRICING.maxProposedDocumentCredits ||
          base + assistantCost > input.budgetAssistantCredits) {
        entries.push(audit("refused-budget", `proposed assistant ${assistantCost}, document ${docCost}`, now));
        return result("refused-budget",
          `That plan would exceed the budget you set for this run (base ${base} + ${assistantCost} assistant, ${docCost} document credits), so nothing was executed or charged beyond the base run. Raise the budget or ask for a smaller plan.`,
          [], step, toolSuccesses, deepLinks);
      }
      return result("needs-approval",
        turn.text?.trim() || "Here is what I propose. Nothing runs until you approve it.",
        proposals, step, toolSuccesses, deepLinks);
    }
  }

  entries.push(audit("step-cap", `max ${maxSteps} steps`, now, base));
  return result("step-cap",
    `Eddy hit the ${maxSteps}-step cap and stopped safely. Nothing was written or spent beyond the base run charge. Ask a narrower question to continue.`,
    [], maxSteps, toolSuccesses, deepLinks);
}

function runReadTool(name: string, args: Record<string, never>, snapshot: AgentSnapshot,
  memory: AgentMemory | undefined, now: Date, deepLinks: AgentRunResult["deepLinks"]) {
  if (name === "list_materials") {
    return {
      courses: snapshot.courses,
      documents: snapshot.documents.map((d) => ({ path: d.path, course: d.course, displayName: d.displayName })),
      decks: snapshot.decks.map((d) => ({ title: d.title, course: d.course, cards: d.cards.length })),
      quizzes: snapshot.quizzes, textbooks: snapshot.textbooks,
    };
  }
  if (name === "search_documents") return searchDocuments(snapshot, String(args.query));
  if (name === "due_and_weak") return dueAndWeak(snapshot, memory, now);
  if (name === "start_review") {
    const target = String(args.target);
    const href = target === "quizzes" ? "/quizzes" : target === "flashcards" ? "/flashcards" : "/planner";
    deepLinks.push({ label: `Start ${target}`, href });
    return { href };
  }
  throw new Error(`unknown read tool ${name}`);
}

let proposalSeq = 0;
function toProposal(name: string, args: Record<string, never>, snapshot: AgentSnapshot,
  memory: AgentMemory | undefined, now: Date): AgentProposal | null {
  proposalSeq += 1;
  const id = `proposal-${now.getTime()}-${proposalSeq}`;
  if (name === "propose_exam_plan") {
    const tasks = buildExamPlanTasks(snapshot, memory, String(args.course), String(args.examDate), now);
    return { id, kind: "create-tasks", costAssistant: 0, costDocument: 0, tasks,
      label: `Create ${tasks.length} revision tasks for ${String(args.course)} before ${String(args.examDate)}` };
  }
  if (name === "create_tasks") {
    const tasks = args.tasks as { title: string; course: string; dueAt: string }[];
    return { id, kind: "create-tasks", costAssistant: 0, costDocument: 0, tasks,
      label: `Create ${tasks.length} planner task${tasks.length === 1 ? "" : "s"}` };
  }
  if (name === "generate_study_set" || name === "generate_textbook") {
    const doc = snapshot.documents.find((d) => d.path === String(args.documentPath));
    if (!doc) return null;
    const studySet = name === "generate_study_set";
    return {
      id, kind: studySet ? "generate-study-set" : "generate-textbook",
      costAssistant: 0, costDocument: studySet ? 1 : 2,
      documentPath: doc.path, course: doc.course,
      label: `Generate ${studySet ? "study set (1 document credit)" : "textbook chapter (2 document credits)"} from ${doc.displayName}`,
    };
  }
  if (name === "council_explain") {
    return { id, kind: "council-explain", costAssistant: 3, costDocument: 0,
      topic: String(args.topic),
      label: `AI Council explain “${String(args.topic)}” (3 assistant credits, topic text only)` };
  }
  if (name === "propose_memory") {
    const kind = String(args.kind);
    const proposal: MemoryProposal | null =
      kind === "style" && args.style ? { kind: "style", style: args.style as never }
      : kind === "exam" && args.course && args.date ? { kind: "exam", course: String(args.course), date: String(args.date) }
      : kind === "correction" && args.text ? { kind: "correction", text: String(args.text) }
      : null;
    if (!proposal) return null;
    return { id, kind: "memory", costAssistant: 0, costDocument: 0, proposal,
      label: `Remember: ${kind === "style" ? `${String(args.style)} explanations`
        : kind === "exam" ? `${String(args.course)} exam on ${String(args.date)}`
        : String(args.text)}` };
  }
  return null;
}

export function agentEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AGENT_ENABLED !== "false";
}
