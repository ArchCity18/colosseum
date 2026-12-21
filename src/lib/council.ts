/**
 * AI Council v1 (study assistant only).
 *
 * Two different-family models (Gemini + Groq GPT-OSS) answer independently
 * in parallel; a Gemini judge compares them and returns a verdict plus an
 * honest record of agreement/differences. Qwen (via the same Groq key) is
 * the tiebreaker: it is only called when the judge finds a material
 * disagreement — except coding questions from technical programmes, where
 * all three run in parallel from the start.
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
 *  - one member fails  -> student gets the other's answer, charged 1.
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

export type CouncilDeps = {
  askGemini: () => Promise<string>;
  askGptOss: () => Promise<string>;
  askQwen: () => Promise<string>;
  /** Returns raw judge text; called again once if parsing fails. */
  judge: (prompt: string, attempt: number) => Promise<string>;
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

async function settle<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

async function judgeWithRetry(
  deps: CouncilDeps,
  members: CouncilMember[]
): Promise<JudgeOutput | null> {
  const prompt = buildJudgePrompt({
    messages: deps.messages,
    members,
    systemInstruction: deps.systemInstruction,
  });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const judged = await settle(deps.judge(prompt, attempt));
    if (!judged.ok) return null;
    const parsed = parseJudgeOutput(judged.value);
    if (parsed) return parsed;
  }
  return null;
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
  const members = settled
    .filter((entry): entry is { id: CouncilMemberId; ok: true; value: string } => entry.ok && Boolean(entry.value.trim()))
    .map((entry) => member(entry.id, entry.value.trim()));
  const errors = settled.filter((entry) => !entry.ok).map((entry) => (entry as { error: unknown }).error);

  if (members.length === 0) return { kind: "all-members-failed", errors };

  if (members.length === 1) {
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
          incomplete: "Council incomplete — one model was unavailable, so this is a single-model answer. You were charged 1 credit.",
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
            tiebreakerUsed: members.some((m) => m.id === "qwen"),
            incomplete:
              "Not enough assistant credits left for a full council verdict (it uses 3). Here are the models' answers without a verdict — turn AI Council off to ask with 1 credit.",
            creditsCharged,
          },
        },
      };
    }
    creditsCharged += 1;
  }

  let tiebreakerUsed = members.some((m) => m.id === "qwen");
  const judged = await judgeWithRetry(deps, members);

  if (!judged) {
    // No fabricated verdict: Gemini answer leads, others are second opinions.
    const lead = members.find((m) => m.id === "gemini") ?? members[0];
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
          incomplete: "The council judge couldn't compare the answers this time, so there is no verdict — compare the models' answers below.",
          creditsCharged,
        },
      },
    };
  }

  // Tiebreaker: material disagreement and Qwen has not spoken yet.
  if (judged.materialDisagreement && !tiebreakerUsed) {
    const qwen = await settle(deps.askQwen());
    if (qwen.ok && qwen.value.trim()) {
      tiebreakerUsed = true;
      const withQwen = [...members, member("qwen", qwen.value.trim())];
      const rejudged = await judgeWithRetry(deps, withQwen);
      if (rejudged) {
        return {
          kind: "ok",
          result: {
            answer: rejudged.verdict,
            council: {
              confidence: rejudged.confidence,
              agreement: rejudged.agreement,
              differences: rejudged.differences,
              members: withQwen,
              tiebreakerUsed,
              creditsCharged,
            },
          },
        };
      }
      // Re-judge failed: keep the first verdict, show Qwen's answer too.
      return {
        kind: "ok",
        result: {
          answer: judged.verdict,
          council: {
            confidence: judged.confidence,
            agreement: judged.agreement,
            differences: judged.differences,
            members: withQwen,
            tiebreakerUsed,
            incomplete: "The models disagreed and the tiebreaker answered, but the final comparison failed — the verdict above is from the first comparison.",
            creditsCharged,
          },
        },
      };
    }
    // Tiebreaker unavailable: first verdict stands, labelled honestly.
    return {
      kind: "ok",
      result: {
        answer: judged.verdict,
        council: {
          confidence: judged.confidence,
          agreement: judged.agreement,
          differences: judged.differences,
          members,
          tiebreakerUsed: false,
          incomplete: "The models materially disagreed and the tiebreaker model was unavailable, so treat this verdict with extra care.",
          creditsCharged,
        },
      },
    };
  }

  return {
    kind: "ok",
    result: {
      answer: judged.verdict,
      council: {
        confidence: judged.confidence,
        agreement: judged.agreement,
        differences: judged.differences,
        members,
        tiebreakerUsed,
        creditsCharged,
      },
    },
  };
}
