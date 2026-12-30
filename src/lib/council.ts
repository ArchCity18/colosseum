/**
 * AI Council v1 (study assistant only).
 *
 * All three models take part in every council question: Gemini + Groq
 * GPT-OSS answer independently in parallel, and Qwen (via the same Groq
 * key) is always the judge — verdict, agreement, differences, confidence.
 * (Archilles, 2026-12-21: "we need him to be like the judge so instead
 * of 2, make it 3" — Qwen must be visible in every council.)
 *
 * Resilience (live lesson, 2026-12-21: Gemini failed through both
 * Flash-Lite fallbacks and the council came back incomplete): if one
 * member fails, Qwen steps in as the second member; if the Gemini judge
 * is unavailable, a Groq model judges instead. Failure reasons are
 * classified and shown in plain words, never as raw provider errors.
 *
 * Privacy boundary: the council only ever receives the assistant
 * conversation, exactly what single mode already sends. PDFs, grades and
 * transcripts never reach Groq/Qwen.
 *
 * Credits: a council question costs 3 assistant credits total (all
 * three models included), charged atomically up front via
 * consume_ai_request_units (migration 0021) -- all-or-nothing, so a
 * student with fewer than 3 credits left is refused before any
 * generation instead of getting a verdict for fewer credits than
 * the price (the old staged 1-then-2 charging race). Refunds keep
 * the old net prices for incomplete councils:
 *  - one member fails  -> Qwen answers as a member instead and the
 *    surviving member's family judges (labelled honestly); verdict
 *    still costs 3. Only if Qwen also fails does the student get a
 *    single-model answer, refunded down to 1.
 *  - Qwen judge fails  -> Gemini, then GPT-OSS, judge instead.
 *  - all members fail  -> refunded down to the 1-credit gate.
 *  - judges all fail   -> member answers shown, still 3 (three
 *    models did run).
 *  - pre-0021 fallback -> staged single credits, topped up after
 *    members answer; if the top-up is refused, both answers are
 *    shown without a verdict, never a silent downgrade.
 */
import { z } from "zod";
import type { AssistantMessage } from "@/lib/groq";
import type { AiUnitsResult } from "@/lib/ai-rate-limit";

export const COUNCIL_CREDIT_COST = 3;
export const SINGLE_ANSWER_CREDIT_COST = 1;

/** Chip copy: the council price is shown in BOTH states so "1 credit"
 *  (the single-answer price) is never mistaken for the council price. */
export function councilChipLabel(on: boolean): string {
  return on ? `AI Council on · ${COUNCIL_CREDIT_COST} credits` : `AI Council · ${COUNCIL_CREDIT_COST} credits`;
}

export function councilChipAriaLabel(on: boolean): string {
  return on
    ? `AI Council on, ${COUNCIL_CREDIT_COST} credits per question. Turn off for a single answer at ${SINGLE_ANSWER_CREDIT_COST} credit`
    : `AI Council off. Turn on for ${COUNCIL_CREDIT_COST} credits per question; a single answer costs ${SINGLE_ANSWER_CREDIT_COST} credit`;
}
export const DEFAULT_JUDGE_MODEL = "qwen/qwen3.8-27b";

export type CouncilMemberId = "gemini" | "gpt-oss" | "qwen";

export type CouncilMember = {
  id: CouncilMemberId;
  label: string;
  answer: string;
};

export const COUNCIL_MEMBER_LABELS: Record<CouncilMemberId, string> = {
  gemini: "Gemini",
  "gpt-oss": "GPT-OSS (Groq)",
  qwen: "Qwen (Groq)",
};

export type CouncilConfidence = "agreed" | "mostly-agreed" | "split";

export const CONFIDENCE_LABELS: Record<CouncilConfidence, string> = {
  agreed: "Agreed",
  "mostly-agreed": "Mostly agreed",
  split: "Split",
};

export type CouncilDifference = {
  topic: string;
  views: { member: string; view: string }[];
  resolution: string;
};

export type CouncilInfo = {
  confidence: CouncilConfidence | null;
  agreement: string[];
  differences: CouncilDifference[];
  members: CouncilMember[];
  tiebreakerUsed: boolean;
  /** Qwen answered as a member because a member failed (normally Qwen judges). */
  substituted?: boolean;
  /** Label of the model that produced the verdict, when there is one. */
  judgedBy?: string;
  /** Plain-word notes, e.g. "Gemini was rate-limited, so Qwen stepped in." */
  notices?: string[];
  /** Set when the council could not complete as promised. */
  incomplete?: string;
  creditsCharged: number;
};

export type CouncilResult = {
  answer: string;
  council: CouncilInfo;
};

/* ------------------------------------------------------------------ */
/* Judge                                                               */
/* ------------------------------------------------------------------ */

const judgeOutputSchema = z.object({
  verdict: z.string().trim().min(1).max(12000),
  agreement: z.array(z.string().trim().min(1).max(500)).max(8).default([]),
  differences: z
    .array(
      z.object({
        topic: z.string().trim().min(1).max(300),
        views: z
          .array(
            z.object({
              member: z.string().trim().min(1).max(80),
              view: z.string().trim().min(1).max(1000),
            })
          )
          .min(1)
          .max(3),
        resolution: z.string().trim().min(1).max(1000),
      })
    )
    .max(6)
    .default([]),
  confidence: z.enum(["agreed", "mostly-agreed", "split"]),
  materialDisagreement: z.boolean(),
});

export type JudgeOutput = z.infer<typeof judgeOutputSchema>;

/** Parse judge JSON, tolerating a markdown fence around it. */
export function parseJudgeOutput(raw: string): JudgeOutput | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }
  const result = judgeOutputSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

export function buildJudgePrompt({
  messages,
  members,
  systemInstruction,
}: {
  messages: AssistantMessage[];
  members: CouncilMember[];
  systemInstruction: string;
}): string {
  const conversation = messages
    .map((message) => `${message.role === "user" ? "Student" : "Assistant"}: ${message.content}`)
    .join("\n\n");
  const answers = members
    .map((member) => `--- Answer from ${member.label} ---\n${member.answer}`)
    .join("\n\n");
  return [
    "You are the judge of a study-assistant AI council. Independent models answered the student's latest question. Compare their answers and produce ONE final verdict answer for the student.",
    `Tutor rules that the verdict must follow: ${systemInstruction}`,
    "Judging rules:",
    "- Compare only. Do not invent new facts; you may correct a clear error in a member answer and must note the correction in differences.",
    "- Check any code for bugs. If code differs, prefer the version that compiles/runs correctly and say why. Preserve correct code exactly, in fenced blocks with language tags.",
    "- If both/all models may be wrong, say so plainly in the verdict instead of pretending consensus.",
    "- materialDisagreement is true only when answers conflict on substance: a different final answer, different code logic/output, or one model containing an error the other does not. Different wording, ordering, or depth is NOT material.",
    "- confidence: \"agreed\" when members substantively agree, \"mostly-agreed\" for minor differences, \"split\" for material disagreement that remains unresolved.",
    "- With two answers, do not claim a majority.",
    "Return ONLY a JSON object, no markdown fence, with exactly these fields:",
    '{"verdict": string, "agreement": string[], "differences": [{"topic": string, "views": [{"member": string, "view": string}], "resolution": string}], "confidence": "agreed"|"mostly-agreed"|"split", "materialDisagreement": boolean}',
    `Conversation:\n${conversation}`,
    answers,
  ].join("\n\n");
}

/* ------------------------------------------------------------------ */
/* Orchestration (providers injected for tests)                        */
/* ------------------------------------------------------------------ */

export type CouncilJudge = {
  id: CouncilMemberId;
  label: string;
  /** Returns raw judge text; called again once if parsing fails. */
  call: (prompt: string, attempt: number) => Promise<string>;
};

export type CouncilDeps = {
  askGemini: () => Promise<string>;
  askGptOss: () => Promise<string>;
  askQwen: () => Promise<string>;
  /** Judge candidates in preference order: Qwen first, then Gemini, GPT-OSS. */
  judges: CouncilJudge[];
  /** Atomically charge `units` assistant credits (migration 0021). */
  consumeCredits: (units: number) => Promise<AiUnitsResult>;
  /** Refund against a charge's reservation; returns units refunded. */
  refundCredits: (units: number, reservationId: string | null) => Promise<number>;
  messages: AssistantMessage[];
  systemInstruction: string;
  /** Route deadline / client abort. Aborted before delivery refunds in full. */
  signal?: AbortSignal;
  /**
   * Credits that stand even on abort because something was already
   * delivered (photo markdown: the 1-credit gate). Default 0.
   */
  abortGateCredits?: number;
};

export type CouncilOutcome =
  | { kind: "ok"; result: CouncilResult }
  | { kind: "limited" }
  | { kind: "unavailable" }
  | { kind: "all-members-failed"; errors: unknown[]; providerRateLimited: boolean }
  | { kind: "aborted"; creditsCharged: number };

/* ------------------------------------------------------------------ */
/* Failure reasons (plain words for students, never raw provider text) */
/* ------------------------------------------------------------------ */

export type FailureReason =
  | "rate-limited"
  | "timeout"
  | "busy"
  | "config"
  | "empty"
  | "unknown";

export function classifyFailure(error: unknown): FailureReason {
  const status =
    error && typeof error === "object" && "status" in error && typeof error.status === "number"
      ? error.status
      : null;
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (status === 429 || /rate.?limit|quota|too many requests/i.test(message)) return "rate-limited";
  if (status === 504 || name === "TimeoutError" || name === "AbortError" || /timed? ?out|deadline/i.test(message)) {
    return "timeout";
  }
  if (status === 503 || status === 502 || status === 500 || /busy|overloaded|unavailable/i.test(message)) return "busy";
  if (status === 401 || status === 403 || status === 404 || /not configured|api key/i.test(message)) return "config";
  if (/empty answer/i.test(message)) return "empty";
  return "unknown";
}

export const FAILURE_PHRASES: Record<FailureReason, string> = {
  "rate-limited": "was rate-limited",
  timeout: "timed out",
  busy: "was busy",
  config: "isn't configured correctly",
  empty: "returned an empty answer",
  unknown: "was unavailable",
};

type MemberFailure = { id: CouncilMemberId; reason: FailureReason };

function failureNote(failure: MemberFailure): string {
  return `${COUNCIL_MEMBER_LABELS[failure.id]} ${FAILURE_PHRASES[failure.reason]}`;
}

async function settle<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

type JudgeSuccess = { output: JudgeOutput; judgedBy: string; failures: MemberFailure[] };

/**
 * Try judge candidates in order. A candidate whose member call already
 * failed is skipped while alternatives exist (it is likely still down).
 * Parse failures get one retry on the same judge; call failures move
 * straight to the next candidate.
 */
async function judgeWithFallback(
  deps: CouncilDeps,
  members: CouncilMember[],
  failedMemberIds: Set<CouncilMemberId>
): Promise<JudgeSuccess | { output: null; failures: MemberFailure[] }> {
  const prompt = buildJudgePrompt({
    messages: deps.messages,
    members,
    systemInstruction: deps.systemInstruction,
  });
  const authorIds = new Set(members.map((m) => m.id));
  // Prefer a judge who did not author a member answer (normally Qwen).
  // If a member failed and Qwen answered instead, every healthy judge is
  // an author — the surviving member judges, disclosed by the label.
  const independent = deps.judges.filter((judge) => !failedMemberIds.has(judge.id) && !authorIds.has(judge.id));
  const healthy = deps.judges.filter((judge) => !failedMemberIds.has(judge.id));
  // Qwen answered as a member in this path, so the surviving member
  // judges before Qwen is asked to judge its own answer.
  const survivorFirst = [...healthy].sort((a, b) => Number(a.id === "qwen") - Number(b.id === "qwen"));
  const ordered = [...independent, ...survivorFirst.filter((judge) => !independent.includes(judge))];
  const candidates = ordered.length > 0 ? ordered : deps.judges;
  const failures: MemberFailure[] = [];
  for (const judge of candidates) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (deps.signal?.aborted) {
        return { output: null, failures };
      }
      const judged = await settle(judge.call(prompt, attempt));
      if (!judged.ok) {
        failures.push({ id: judge.id, reason: classifyFailure(judged.error) });
        break;
      }
      const parsed = parseJudgeOutput(judged.value);
      if (parsed) return { output: parsed, judgedBy: judge.label, failures };
      if (attempt === 1) failures.push({ id: judge.id, reason: "empty" });
    }
  }
  return { output: null, failures };
}

function member(id: CouncilMemberId, answer: string): CouncilMember {
  return { id, label: COUNCIL_MEMBER_LABELS[id], answer };
}

export async function runCouncil(deps: CouncilDeps): Promise<CouncilOutcome> {
  // Aborted before charging: no charge, no provider call.
  if (deps.signal?.aborted) return { kind: "aborted", creditsCharged: 0 };
  // Full price up front, all-or-nothing: no free generation at the
  // limit, and no verdict for fewer credits than the price.
  const charge = await deps.consumeCredits(COUNCIL_CREDIT_COST);
  if (charge.result === "limited") return { kind: "limited" };
  if (charge.result === "unavailable") return { kind: "unavailable" };
  let creditsCharged = charge.charged;
  // Refund down to a net price, reporting only what actually landed.
  const refundDownTo = async (netCredits: number) => {
    if (creditsCharged > netCredits) {
      creditsCharged -= await deps.refundCredits(
        creditsCharged - netCredits,
        charge.reservationId
      );
    }
  };

  const memberCalls: { id: CouncilMemberId; call: () => Promise<string> }[] = [
    { id: "gemini", call: deps.askGemini },
    { id: "gpt-oss", call: deps.askGptOss },
  ];

  const settled = await Promise.all(memberCalls.map(async ({ id, call }) => ({ id, ...(await settle(call())) })));
  const members: CouncilMember[] = [];
  const failures: MemberFailure[] = [];
  const errors: unknown[] = [];
  for (const entry of settled) {
    if (entry.ok && entry.value.trim()) {
      members.push(member(entry.id, entry.value.trim()));
    } else {
      const error = entry.ok ? new Error("Model returned an empty answer") : entry.error;
      failures.push({ id: entry.id, reason: classifyFailure(error) });
      errors.push(error);
    }
  }

  const notices: string[] = [];
  let substituted = false;
  // Member failure: Qwen (normally the judge) answers as a member so the
  // student still gets two compared answers; judging falls to the
  // surviving member's family, labelled in the panel.
  if (members.length < 2) {
    const qwen = await settle(deps.askQwen());
    if (qwen.ok && qwen.value.trim()) {
      members.push(member("qwen", qwen.value.trim()));
      if (failures.length > 0) {
        substituted = members.length >= 2;
        notices.push(
          substituted
            ? `${failures.map(failureNote).join(" and ")}, so Qwen stepped in.`
            : `${failures.map(failureNote).join(" and ")}, so Qwen answered instead.`
        );
      }
    } else {
      const error = qwen.ok ? new Error("Model returned an empty answer") : qwen.error;
      failures.push({ id: "qwen", reason: classifyFailure(error) });
      errors.push(error);
    }
  }

  if (members.length === 0) {
    if (deps.signal?.aborted) {
      // Nothing was delivered: refund down to the delivered-work
      // gate only (0 for text council, 1 when photo markdown stands).
      await refundDownTo(deps.abortGateCredits ?? 0);
      return { kind: "aborted", creditsCharged };
    }
    await refundDownTo(SINGLE_ANSWER_CREDIT_COST);
    return {
      kind: "all-members-failed",
      errors,
      // Distinct provider-limit state (audit P0-2): every member was
      // rate-limited, so this is the shared provider ceiling, not the
      // student's credits. Mixed failures stay a generic council failure.
      providerRateLimited: failures.length > 0 && failures.every((f) => f.reason === "rate-limited"),
    };
  }

  const failedMemberIds = new Set(failures.map((failure) => failure.id));

  if (members.length === 1) {
    if (deps.signal?.aborted) {
      await refundDownTo(deps.abortGateCredits ?? 0);
      return { kind: "aborted", creditsCharged };
    }
    await refundDownTo(SINGLE_ANSWER_CREDIT_COST);
    const why = failures.length > 0 ? `${failures.map(failureNote).join(" and ")} — ` : "";
    return {
      kind: "ok",
      result: {
        answer: members[0].answer,
        council: {
          confidence: null,
          agreement: [],
          differences: [],
          members,
          tiebreakerUsed: false,
          substituted,
          notices,
          incomplete: `Council incomplete — ${why}this is a single-model answer. You were charged ${creditsCharged} credit${creditsCharged === 1 ? "" : "s"}.`,
          creditsCharged,
        },
      },
    };
  }

  // At least two members answered. The atomic charge already paid
  // in full; only the pre-0021 staged fallback may still owe the
  // remainder. If it cannot be charged, no verdict is produced --
  // the student is told plainly and shown both answers.
  while (creditsCharged < COUNCIL_CREDIT_COST) {
    const extra = await deps.consumeCredits(1);
    if (extra.result !== "allowed") {
      return {
        kind: "ok",
        result: {
          answer: members[0].answer,
          council: {
            confidence: null,
            agreement: [],
            differences: [],
            members,
            tiebreakerUsed: false,
            substituted,
            notices,
            incomplete:
              extra.result === "unavailable"
                ? `The credit check was unavailable, so no verdict was produced. You were charged ${creditsCharged} credit${creditsCharged === 1 ? "" : "s"} for the models' answers below — please try again in a minute.`
                : `Not enough assistant credits left for a full council verdict (it uses 3). You were charged ${creditsCharged} credit${creditsCharged === 1 ? "" : "s"} for the models' answers below, without a verdict — turn AI Council off to ask with 1 credit.`,
            creditsCharged,
          },
        },
      };
    }
    creditsCharged += extra.charged;
  }

  const tiebreakerUsed = false;
  if (deps.signal?.aborted) {
    await refundDownTo(deps.abortGateCredits ?? 0);
    return { kind: "aborted", creditsCharged };
  }
  const judged = await judgeWithFallback(deps, members, failedMemberIds);
  if (!judged.output && deps.signal?.aborted) {
    await refundDownTo(deps.abortGateCredits ?? 0);
    return { kind: "aborted", creditsCharged };
  }

  if (!judged.output) {
    // No fabricated verdict: lead answer first, others are second opinions.
    const lead = members.find((m) => m.id === "gemini") ?? members[0];
    const judgeWhy =
      judged.failures.length > 0
        ? ` (${judged.failures.map(failureNote).join("; ")})`
        : "";
    return {
      kind: "ok",
      result: {
        answer: lead.answer,
        council: {
          confidence: null,
          agreement: [],
          differences: [],
          members,
          tiebreakerUsed,
          substituted,
          notices,
          incomplete: `The council judge couldn't compare the answers this time${judgeWhy}, so there is no verdict — compare the models' answers below.`,
          creditsCharged,
        },
      },
    };
  }

  const first = judged.output;
  const judgedBy = judged.judgedBy;
  if (judged.failures.length > 0) {
    notices.push(`${judged.failures.map(failureNote).join(" and ")}, so ${judgedBy} judged instead.`);
  }

  return {
    kind: "ok",
    result: {
      answer: first.verdict,
      council: {
        confidence: first.confidence,
        agreement: first.agreement,
        differences: first.differences,
        members,
        tiebreakerUsed,
        substituted,
        judgedBy,
        notices,
        creditsCharged,
      },
    },
  };
}
