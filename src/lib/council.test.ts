import assert from "node:assert/strict";
import test from "node:test";
import {
  buildJudgePrompt,
  classifyFailure,
  isCodingQuestion,
  parseJudgeOutput,
  runCouncil,
  type CouncilDeps,
} from "@/lib/council";
import type { AiLimitResult } from "@/lib/ai-rate-limit";

const messages = [{ role: "user" as const, content: "Explain recursion" }];
const itProgramme = { id: "information-technology" as const };
const businessProgramme = { id: "business" as const };

function judgeJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    verdict: "Final answer",
    agreement: ["Both defined recursion"],
    differences: [],
    confidence: "agreed",
    materialDisagreement: false,
    ...overrides,
  });
}

type DepsOverrides = Partial<CouncilDeps> & {
  /** Shorthand: single Gemini judge. */
  judge?: (prompt: string, attempt: number) => Promise<string>;
};

function makeDeps(overrides: DepsOverrides = {}): CouncilDeps & { consumed: () => number } {
  let credits = 0;
  const { judge, ...rest } = overrides;
  const deps: CouncilDeps = {
    askGemini: async () => "Gemini answer",
    askGptOss: async () => "GPT-OSS answer",
    askQwen: async () => "Qwen answer",
    judges: [
      { id: "gemini", label: "Gemini", call: judge ?? (async () => judgeJson()) },
      { id: "gpt-oss", label: "GPT-OSS (Groq)", call: async () => judgeJson({ verdict: "Groq-judged verdict" }) },
      { id: "qwen", label: "Qwen (Groq)", call: async () => judgeJson({ verdict: "Qwen-judged verdict" }) },
    ],
    consumeCredit: async (): Promise<AiLimitResult> => {
      credits += 1;
      return "allowed";
    },
    messages,
    systemInstruction: "Be a tutor.",
    qwenInParallel: false,
    ...rest,
  };
  return Object.assign(deps, { consumed: () => credits });
}

function httpError(status: number, message = "provider error"): Error {
  return Object.assign(new Error(message), { status });
}

test("coding detection requires technical programme and clear coding intent", () => {
  assert.equal(isCodingQuestion([{ role: "user", content: "Write a Java program to sort an array" }], itProgramme), true);
  assert.equal(isCodingQuestion([{ role: "user", content: "```c\nint main(void){}\n``` why does this fail?" }], itProgramme), true);
  assert.equal(isCodingQuestion([{ role: "user", content: "Debug this Python function" }], itProgramme), true);
  assert.equal(isCodingQuestion([{ role: "user", content: "Write a Java program to sort an array" }], businessProgramme), false);
  assert.equal(isCodingQuestion([{ role: "user", content: "Explain supply and demand" }], itProgramme), false);
  assert.equal(isCodingQuestion([{ role: "user", content: "What is Java?" }], itProgramme), false);
  assert.equal(isCodingQuestion(messages, null), false);
});

test("judge output parsing tolerates fences and rejects bad shapes", () => {
  assert.equal(parseJudgeOutput(judgeJson())?.verdict, "Final answer");
  assert.equal(parseJudgeOutput("```json\n" + judgeJson() + "\n```")?.confidence, "agreed");
  assert.equal(parseJudgeOutput("not json"), null);
  assert.equal(parseJudgeOutput(JSON.stringify({ verdict: "x" })), null);
  assert.equal(parseJudgeOutput(judgeJson({ confidence: "certain" })), null);
});

test("judge prompt includes members, rules and JSON contract", () => {
  const prompt = buildJudgePrompt({
    messages,
    members: [
      { id: "gemini", label: "Gemini", answer: "A" },
      { id: "gpt-oss", label: "GPT-OSS (Groq)", answer: "B" },
    ],
    systemInstruction: "Be a tutor.",
  });
  assert.match(prompt, /Answer from Gemini/);
  assert.match(prompt, /materialDisagreement/);
  assert.match(prompt, /do not claim a majority/i);
});

test("happy path: verdict, 3 credits, no tiebreaker when agreed", async () => {
  let qwenCalls = 0;
  const deps = makeDeps({ askQwen: async () => { qwenCalls += 1; return "Qwen"; } });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.answer, "Final answer");
  assert.equal(outcome.result.council.confidence, "agreed");
  assert.equal(outcome.result.council.creditsCharged, 3);
  assert.equal(outcome.result.council.tiebreakerUsed, false);
  assert.equal(qwenCalls, 0);
  assert.equal(deps.consumed(), 3);
});

test("material disagreement calls Qwen tiebreaker and re-judges", async () => {
  let judgeCalls = 0;
  const deps = makeDeps({
    judge: async () => {
      judgeCalls += 1;
      return judgeCalls === 1
        ? judgeJson({ confidence: "split", materialDisagreement: true, verdict: "Unresolved" })
        : judgeJson({ confidence: "mostly-agreed", materialDisagreement: false, verdict: "2 of 3 models agreed: Final" });
    },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.answer, "2 of 3 models agreed: Final");
  assert.equal(outcome.result.council.tiebreakerUsed, true);
  assert.equal(outcome.result.council.members.length, 3);
  assert.equal(outcome.result.council.creditsCharged, 3);
});

test("coding parallel mode includes Qwen from the start", async () => {
  const deps = makeDeps({ qwenInParallel: true });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.council.members.length, 3);
  assert.equal(outcome.result.council.tiebreakerUsed, true);
});

test("Gemini down: Qwen steps in, Groq judges, verdict costs 3", async () => {
  const deps = makeDeps({
    askGemini: async () => { throw httpError(429, "quota exceeded"); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.answer, "Groq-judged verdict");
  assert.equal(outcome.result.council.substituted, true);
  assert.equal(outcome.result.council.judgedBy, "GPT-OSS (Groq)");
  assert.deepEqual(outcome.result.council.members.map((m) => m.id), ["gpt-oss", "qwen"]);
  assert.match(outcome.result.council.notices?.[0] ?? "", /Gemini was rate-limited, so Qwen stepped in/);
  assert.equal(outcome.result.council.creditsCharged, 3);
  assert.equal(deps.consumed(), 3);
});

test("GPT-OSS down: Qwen steps in, Gemini still judges", async () => {
  const deps = makeDeps({
    askGptOss: async () => { throw httpError(503, "busy"); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.answer, "Final answer");
  assert.equal(outcome.result.council.substituted, true);
  assert.equal(outcome.result.council.judgedBy, "Gemini");
  assert.deepEqual(outcome.result.council.members.map((m) => m.id), ["gemini", "qwen"]);
  assert.match(outcome.result.council.notices?.[0] ?? "", /GPT-OSS \(Groq\) was busy, so Qwen stepped in/);
  assert.equal(outcome.result.council.creditsCharged, 3);
});

test("member and substitute both down: single answer, 1 credit, reasons shown", async () => {
  const deps = makeDeps({
    askGemini: async () => { throw httpError(429); },
    askQwen: async () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.answer, "GPT-OSS answer");
  assert.match(outcome.result.council.incomplete ?? "", /Gemini was rate-limited and Qwen \(Groq\) timed out/);
  assert.equal(outcome.result.council.creditsCharged, 1);
  assert.equal(deps.consumed(), 1);
});

test("coding parallel: one of three down, council continues with two", async () => {
  const deps = makeDeps({
    qwenInParallel: true,
    askGemini: async () => { throw httpError(503); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.council.members.length, 2);
  assert.equal(outcome.result.council.substituted, false);
  assert.match(outcome.result.council.notices?.[0] ?? "", /continued with 2 models/);
  assert.equal(outcome.result.council.judgedBy, "GPT-OSS (Groq)");
});

test("all members failing is an error outcome, charged only the gate", async () => {
  const deps = makeDeps({
    askGemini: async () => { throw new Error("down"); },
    askGptOss: async () => { throw new Error("down"); },
    askQwen: async () => { throw new Error("down"); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "all-members-failed");
  assert.equal(deps.consumed(), 1);
});

test("gate limited/unavailable refuses before any generation", async () => {
  let generated = 0;
  const limited = makeDeps({
    consumeCredit: async () => "limited",
    askGemini: async () => { generated += 1; return "x"; },
  });
  assert.equal((await runCouncil(limited)).kind, "limited");
  const unavailable = makeDeps({ consumeCredit: async () => "unavailable" });
  assert.equal((await runCouncil(unavailable)).kind, "unavailable");
  assert.equal(generated, 0);
});

test("insufficient credits for verdict: both answers, no fabricated verdict", async () => {
  let calls = 0;
  const deps = makeDeps({
    consumeCredit: async (): Promise<AiLimitResult> => {
      calls += 1;
      return calls === 1 ? "allowed" : "limited";
    },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.council.confidence, null);
  assert.equal(outcome.result.council.members.length, 2);
  assert.match(outcome.result.council.incomplete ?? "", /Not enough assistant credits/);
  assert.equal(outcome.result.council.creditsCharged, 1);
});

test("all judges failing returns member answers, no verdict", async () => {
  let judgeCalls = 0;
  const badJudge = async () => { judgeCalls += 1; return "not json"; };
  const deps = makeDeps({
    judges: [
      { id: "gemini", label: "Gemini", call: badJudge },
      { id: "gpt-oss", label: "GPT-OSS (Groq)", call: badJudge },
      { id: "qwen", label: "Qwen (Groq)", call: badJudge },
    ],
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(judgeCalls, 6); // parse retry per judge candidate
  assert.equal(outcome.result.answer, "Gemini answer");
  assert.equal(outcome.result.council.confidence, null);
  assert.match(outcome.result.council.incomplete ?? "", /no verdict/);
});

test("judge parse retry can recover", async () => {
  let judgeCalls = 0;
  const deps = makeDeps({
    judge: async () => { judgeCalls += 1; return judgeCalls === 1 ? "oops" : judgeJson(); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.answer, "Final answer");
});

test("tiebreaker failure keeps first verdict, labelled", async () => {
  const deps = makeDeps({
    judge: async () => judgeJson({ confidence: "split", materialDisagreement: true, verdict: "First verdict" }),
    askQwen: async () => { throw new Error("preview gone"); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.answer, "First verdict");
  assert.equal(outcome.result.council.tiebreakerUsed, false);
  assert.match(outcome.result.council.incomplete ?? "", /tiebreaker was unavailable/);
});

test("Gemini judge call failure falls back to Groq judge with label", async () => {
  const deps = makeDeps({
    judges: [
      { id: "gemini", label: "Gemini", call: async () => { throw httpError(503); } },
      { id: "gpt-oss", label: "GPT-OSS (Groq)", call: async () => judgeJson({ verdict: "Groq-judged verdict" }) },
      { id: "qwen", label: "Qwen (Groq)", call: async () => judgeJson() },
    ],
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.answer, "Groq-judged verdict");
  assert.equal(outcome.result.council.judgedBy, "GPT-OSS (Groq)");
  assert.match(outcome.result.council.notices?.join(" ") ?? "", /Gemini was busy, so GPT-OSS \(Groq\) judged instead/);
  assert.equal(outcome.result.council.creditsCharged, 3);
});

test("failure classification covers quota, timeout, busy, config, empty", () => {
  assert.equal(classifyFailure(httpError(429)), "rate-limited");
  assert.equal(classifyFailure(new Error("RESOURCE_EXHAUSTED quota")), "rate-limited");
  assert.equal(classifyFailure(httpError(504)), "timeout");
  assert.equal(classifyFailure(Object.assign(new Error("x"), { name: "AbortError" })), "timeout");
  assert.equal(classifyFailure(httpError(503)), "busy");
  assert.equal(classifyFailure(httpError(403)), "config");
  assert.equal(classifyFailure(httpError(404)), "config");
  assert.equal(classifyFailure(new Error("Groq returned an empty answer")), "empty");
  assert.equal(classifyFailure(new Error("mystery")), "unknown");
});
