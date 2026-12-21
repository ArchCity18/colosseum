/**
 * AI Council v1 (study assistant only).
 *
 * Two different-family models (Gemini + Groq GPT-OSS) answer independently
 * in parallel; a judge compares them and returns a verdict plus an honest
 * record of agreement/differences. Qwen (via the same Groq key) is the
 * tiebreaker on material disagreement — except coding questions from
 * technical programmes, where all three run in parallel from the start.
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
 * Credits: a council question costs 3 assistant credits total (tiebreaker
 * included). The consume_ai_request RPC can only consume — there is no
 * peek or refund — so charging is staged: 1 credit up front as a gate
 * (prevents free generation at the limit), then the remaining 2 only once
 * at least two members have answered. Consequences, deliberately:
 *  - one member fails  -> Qwen steps in and the verdict still costs 3;
 *    only if the substitute also fails does the student get a
 *    single-model answer, charged 1.
 *  - fewer than 3 credits available -> no judge verdict is produced; the
 *    student is told plainly and shown both member answers (never a
 *    silent downgrade, never credits burned for nothing).
 *  - race: concurrent requests can each pass the 1-credit gate before the
 *    others consume their remaining credits, so a student near the hourly
 *    cap may occasionally get a council verdict for fewer than 3 credits.
 *    Bounded by the gate (every council still costs at least 1 and the
 *    hourly cap still applies); a p_units RPC parameter would close it.
 */
import { z } from "zod";
import { isTechnicalProgramme, type ProgrammeSelection } from "@/lib/programme";
import type { AssistantMessage } from "@/lib/groq";
import type { AiLimitResult } from "@/lib/ai-rate-limit";

export const COUNCIL_CREDIT_COST = 3;
export const DEFAULT_TIEBREAKER_MODEL = "qwen/qwen3.8-27b";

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
  /** Qwen replaced a failed member rather than breaking a tie. */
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
/* Coding detection                                                    */
/* ------------------------------------------------------------------ */

/**
 * Heuristic, deliberately conservative: Qwen joins in parallel only when
 * the programme is technical AND the latest question clearly involves
 * code (a fenced block, code syntax, a named language with a coding verb,
 * or a compile/debug ask). Everything else still gets Qwen as tiebreaker
 * if the first two models materially disagree.
 */
export function isCodingQuestion(
  messages: AssistantMessage[],
  programme: ProgrammeSelection | null | undefined
): boolean {
  if (!isTechnicalProgramme(programme)) return false;
  const lastUser = [...messages].reverse().find((message) => message.role === "user");
  if (!lastUser) return false;
  const text = lastUser.content;
  if (/```/.test(text)) return true;
  // Obvious code syntax pasted into the question.
  if (/#include\s*<|public\s+static\s+void|def\s+\w+\s*\(|function\s+\w+\s*\(|console\.log|System\.out|printf\s*\(|SELECT\s+.+\s+FROM\s+/i.test(text)) {
    return true;
  }
  const language =
    /\b(c\+\+|c#|java|javascript|typescript|python|php|sql|html|css|rust|golang|kotlin|swift|vb\.net|assembly)\b/i.test(text) ||
    /\b(write|code|program|compile|debug)\b[^.?!]*\bin c\b/i.test(text);
  const codingVerb =
    /\b(write|code|coding|program|compile|debug|fix|implement|algorithm|loop|array|function|class|variable|syntax|error|bug|output of|recursion|pointer|stack|queue|linked list|binary tree|sorting)\b/i.test(text);
  return language && codingVerb;
}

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
    members.length >= 3
      ? "- With three answers, note in the verdict where two of three agreed (\"2 of 3 models agreed…\") when that is how a difference was settled."
      : "- With two answers, do not claim a majority.",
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
  /** Judge candidates in preference order (Gemini first normally). */
  judges: CouncilJudge[];
  consumeCredit: () => Promise<AiLimitResult>;
  messages: AssistantMessage[];
  systemInstruction: string;
  /** Run Qwen in parallel from the start (coding + technical programme). */
  qwenInParallel: boolean;
};

export type CouncilOutcome =
  | { kind: "ok"; result: CouncilResult }
  | { kind: "limited" }
  | { kind: "unavailable" }
  | { kind: "all-members-failed"; errors: unknown[] };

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
  const healthy = deps.judges.filter((judge) => !failedMemberIds.has(judge.id));
  const candidates = healthy.length > 0 ? healthy : deps.judges;
  const failures: MemberFailure[] = [];
  for (const judge of candidates) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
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
  // 1-credit gate first: no free generation when already at the limit.
  const gate = await deps.consumeCredit();
  if (gate === "limited") return { kind: "limited" };
  if (gate === "unavailable") return { kind: "unavailable" };
  let creditsCharged = 1;

  const memberCalls: { id: CouncilMemberId; call: () => Promise<string> }[] = [
    { id: "gemini", call: deps.askGemini },
    { id: "gpt-oss", call: deps.askGptOss },
  ];
  if (deps.qwenInParallel) memberCalls.push({ id: "qwen", call: deps.askQwen });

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
  const qwenAttempted = memberCalls.some((entry) => entry.id === "qwen");

  // Substitution: fewer than two members and Qwen has not spoken yet.
  // Qwen steps in so the student still gets a compared verdict.
  if (members.length < 2 && !qwenAttempted) {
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
  } else if (failures.length > 0 && members.length >= 2) {
    // Coding parallel mode: one of three failed, council continues.
    notices.push(`${failures.map(failureNote).join(" and ")}, so the council continued with ${members.length} models.`);
  }

  if (members.length === 0) return { kind: "all-members-failed", errors };

  const failedMemberIds = new Set(failures.map((failure) => failure.id));

  if (members.length === 1) {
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
          incomplete: `Council incomplete — ${why}this is a single-model answer. You were charged 1 credit.`,
          creditsCharged,
        },
      },
    };
  }

  // At least two members answered: charge the remaining council credits
  // before judging. If they are not available, no verdict is produced —
  // the student is told plainly and shown both answers.
  for (let i = creditsCharged; i < COUNCIL_CREDIT_COST; i += 1) {
    const extra = await deps.consumeCredit();
    if (extra !== "allowed") {
      return {
        kind: "ok",
        result: {
          answer: members[0].answer,
          council: {
            confidence: null,
            agreement: [],
            differences: [],
            members,
            tiebreakerUsed: members.some((m) => m.id === "qwen") && !substituted,
            substituted,
            notices,
            incomplete:
              "Not enough assistant credits left for a full council verdict (it uses 3). Here are the models' answers without a verdict — turn AI Council off to ask with 1 credit.",
            creditsCharged,
          },
        },
      };
    }
    creditsCharged += 1;
  }

  let tiebreakerUsed = members.some((m) => m.id === "qwen") && !substituted;
  const judged = await judgeWithFallback(deps, members, failedMemberIds);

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

  // Tiebreaker: material disagreement and Qwen has not spoken yet.
  if (first.materialDisagreement && !members.some((m) => m.id === "qwen")) {
    const qwen = await settle(deps.askQwen());
    if (qwen.ok && qwen.value.trim()) {
      tiebreakerUsed = true;
      const withQwen = [...members, member("qwen", qwen.value.trim())];
      const rejudged = await judgeWithFallback(deps, withQwen, failedMemberIds);
      if (rejudged.output) {
        if (rejudged.failures.length > 0) {
          notices.push(`${rejudged.failures.map(failureNote).join(" and ")}, so ${rejudged.judgedBy} judged instead.`);
        }
        return {
          kind: "ok",
          result: {
            answer: rejudged.output.verdict,
            council: {
              confidence: rejudged.output.confidence,
              agreement: rejudged.output.agreement,
              differences: rejudged.output.differences,
              members: withQwen,
              tiebreakerUsed,
              substituted,
              judgedBy: rejudged.judgedBy,
              notices,
              creditsCharged,
            },
          },
        };
      }
      // Re-judge failed: keep the first verdict, show Qwen's answer too.
      return {
        kind: "ok",
        result: {
          answer: first.verdict,
          council: {
            confidence: first.confidence,
            agreement: first.agreement,
            differences: first.differences,
            members: withQwen,
            tiebreakerUsed,
            substituted,
            judgedBy,
            notices,
            incomplete: "The models disagreed and the tiebreaker answered, but the final comparison failed — the verdict above is from the first comparison.",
            creditsCharged,
          },
        },
      };
    }
    // Tiebreaker unavailable: first verdict stands, labelled with reason.
    const error = qwen.ok ? new Error("Model returned an empty answer") : qwen.error;
    const reason = classifyFailure(error);
    return {
      kind: "ok",
      result: {
        answer: first.verdict,
        council: {
          confidence: first.confidence,
          agreement: first.agreement,
          differences: first.differences,
          members,
          tiebreakerUsed: false,
          substituted,
          judgedBy,
          notices,
          incomplete: `The models materially disagreed and the tiebreaker ${FAILURE_PHRASES[reason]}, so treat this verdict with extra care.`,
          creditsCharged,
        },
      },
    };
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
