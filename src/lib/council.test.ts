import assert from "node:assert/strict";
import test from "node:test";
import {
  buildJudgePrompt,
  classifyFailure,
  councilChipAriaLabel,
  councilChipLabel,
  parseJudgeOutput,
  runCouncil,
  type CouncilDeps,
} from "@/lib/council";
import type { AiUnitsResult } from "@/lib/ai-rate-limit";

const messages = [{ role: "user" as const, content: "Explain recursion" }];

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
  /** Shorthand: Qwen judge (the standing judge). */
  judge?: (prompt: string, attempt: number) => Promise<string>;
};

function makeDeps(overrides: DepsOverrides = {}): CouncilDeps & { consumed: () => number } {
  let credits = 0;
  const { refundCredits: refundOverride, ...restOverrides } = overrides;
  const { judge, ...rest } = restOverrides;
  const deps: CouncilDeps = {
    askGemini: async () => "Gemini answer",
    askGptOss: async () => "GPT-OSS answer",
    askQwen: async () => "Qwen answer",
    judges: [
      { id: "qwen", label: "Qwen (Groq)", call: judge ?? (async () => judgeJson()) },
      { id: "gemini", label: "Gemini", call: async () => judgeJson({ verdict: "Gemini-judged verdict" }) },
      { id: "gpt-oss", label: "GPT-OSS (Groq)", call: async () => judgeJson({ verdict: "Groq-judged verdict" }) },
    ],
    consumeCredits: async (units: number): Promise<AiUnitsResult> => {
      credits += units;
      return { result: "allowed", reservationId: "reservation-1", charged: units, staged: false };
    },
    refundCredits: refundOverride ?? (async (units: number) => {
      credits -= units;
      return units;
    }),
    messages,
    systemInstruction: "Be a tutor.",
    ...rest,
  };
  return Object.assign(deps, { consumed: () => credits });
}

function httpError(status: number, message = "provider error"): Error {
  return Object.assign(new Error(message), { status });
}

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

test("happy path: Qwen always judges, 3 credits, Qwen never a member", async () => {
  let qwenCalls = 0;
  const deps = makeDeps({ askQwen: async () => { qwenCalls += 1; return "Qwen"; } });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.answer, "Final answer");
  assert.equal(outcome.result.council.confidence, "agreed");
  assert.equal(outcome.result.council.creditsCharged, 3);
  assert.equal(outcome.result.council.judgedBy, "Qwen (Groq)");
  assert.deepEqual(outcome.result.council.members.map((m) => m.id), ["gemini", "gpt-oss"]);
  assert.equal(qwenCalls, 0);
  assert.equal(deps.consumed(), 3);
});

test("material disagreement: Qwen judge verdict stands, split shown honestly", async () => {
  const deps = makeDeps({
    judge: async () => judgeJson({ confidence: "split", materialDisagreement: true, verdict: "Split verdict" }),
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.answer, "Split verdict");
  assert.equal(outcome.result.council.confidence, "split");
  assert.equal(outcome.result.council.judgedBy, "Qwen (Groq)");
  assert.equal(outcome.result.council.members.length, 2);
  assert.equal(outcome.result.council.creditsCharged, 3);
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

test("GPT-OSS down: Qwen answers as member, Gemini judges", async () => {
  const deps = makeDeps({
    askGptOss: async () => { throw httpError(503, "busy"); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.answer, "Gemini-judged verdict");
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

test("all members failing is an error outcome, refunded down to the gate", async () => {
  const deps = makeDeps({
    askGemini: async () => { throw new Error("down"); },
    askGptOss: async () => { throw new Error("down"); },
    askQwen: async () => { throw new Error("down"); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "all-members-failed");
  assert.equal(deps.consumed(), 1);
});

test("all members rate-limited is a distinct provider-limit outcome", async () => {
  const deps = makeDeps({
    askGemini: async () => { throw httpError(429, "quota exceeded"); },
    askGptOss: async () => { throw httpError(429, "rate limit"); },
    askQwen: async () => { throw httpError(429, "too many requests"); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "all-members-failed");
  if (outcome.kind !== "all-members-failed") return;
  assert.equal(outcome.providerRateLimited, true);
  assert.equal(deps.consumed(), 1, "refunded down to the 1-credit gate");
});

test("mixed member failures are not labelled a provider limit", async () => {
  const deps = makeDeps({
    askGemini: async () => { throw httpError(429, "quota exceeded"); },
    askGptOss: async () => { throw httpError(503, "busy"); },
    askQwen: async () => { throw new Error("down"); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "all-members-failed");
  if (outcome.kind !== "all-members-failed") return;
  assert.equal(outcome.providerRateLimited, false);
});

test("gate limited/unavailable refuses before any generation", async () => {
  let generated = 0;
  const limited = makeDeps({
    consumeCredits: async () => ({ result: "limited", reservationId: null, charged: 0, staged: false }),
    askGemini: async () => { generated += 1; return "x"; },
  });
  assert.equal((await runCouncil(limited)).kind, "limited");
  const unavailable = makeDeps({
    consumeCredits: async () => ({ result: "unavailable", reservationId: null, charged: 0, staged: false }),
  });
  assert.equal((await runCouncil(unavailable)).kind, "unavailable");
  assert.equal(generated, 0);
});

test("staged fallback top-up refused: both answers, no fabricated verdict", async () => {
  let calls = 0;
  const deps = makeDeps({
    consumeCredits: async (): Promise<AiUnitsResult> => {
      calls += 1;
      return calls === 1
        ? { result: "allowed", reservationId: null, charged: 1, staged: true }
        : { result: "limited", reservationId: null, charged: 0, staged: true };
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
      { id: "qwen", label: "Qwen (Groq)", call: badJudge },
      { id: "gemini", label: "Gemini", call: badJudge },
      { id: "gpt-oss", label: "GPT-OSS (Groq)", call: badJudge },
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

test("Qwen judge failure falls back to Gemini judge, labelled", async () => {
  const deps = makeDeps({
    judge: async () => { throw httpError(503); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.answer, "Gemini-judged verdict");
  assert.equal(outcome.result.council.judgedBy, "Gemini");
  assert.match(outcome.result.council.notices?.join(" ") ?? "", /Qwen \(Groq\) was busy, so Gemini judged instead/);
  assert.equal(outcome.result.council.creditsCharged, 3);
});

test("Qwen and Gemini judges down: GPT-OSS judges with label", async () => {
  const deps = makeDeps({
    judges: [
      { id: "qwen", label: "Qwen (Groq)", call: async () => { throw httpError(503); } },
      { id: "gemini", label: "Gemini", call: async () => { throw httpError(503); } },
      { id: "gpt-oss", label: "GPT-OSS (Groq)", call: async () => judgeJson({ verdict: "Groq-judged verdict" }) },
    ],
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.answer, "Groq-judged verdict");
  assert.equal(outcome.result.council.judgedBy, "GPT-OSS (Groq)");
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

test("council chip shows the 3-credit council price in both states", () => {
  assert.equal(councilChipLabel(false), "AI Council · 3 credits");
  assert.equal(councilChipLabel(true), "AI Council on · 3 credits");
  assert.match(councilChipAriaLabel(false), /single answer costs 1 credit/);
  assert.match(councilChipAriaLabel(true), /3 credits per question/);
});


test("refund failure is reported honestly in creditsCharged", async () => {
  const deps = makeDeps({
    askGemini: async () => { throw httpError(429); },
    askQwen: async () => { throw httpError(503); },
    refundCredits: async () => 0,
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.council.creditsCharged, 3, "no refund landed, no pretend price");
  assert.match(outcome.result.council.incomplete ?? "", /charged 3 credits/);
});

test("aborted before charging: no charge, no provider call", async () => {
  const controller = new AbortController();
  controller.abort();
  let memberCalls = 0;
  const deps = makeDeps({
    signal: controller.signal,
    askGemini: async () => { memberCalls += 1; return "x"; },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "aborted");
  assert.equal(deps.consumed(), 0);
  assert.equal(memberCalls, 0);
});

test("abort while members run refunds in full (nothing delivered)", async () => {
  const controller = new AbortController();
  const deps = makeDeps({
    signal: controller.signal,
    askGemini: async () => { controller.abort(); throw Object.assign(new Error("aborted"), { name: "AbortError" }); },
    askGptOss: async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); },
    askQwen: async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "aborted");
  if (outcome.kind === "aborted") assert.equal(outcome.creditsCharged, 0);
  assert.equal(deps.consumed(), 0);
});

test("photo council abort keeps only the delivered-markdown gate credit", async () => {
  const controller = new AbortController();
  const deps = makeDeps({
    signal: controller.signal,
    abortGateCredits: 1,
    askGemini: async () => { controller.abort(); throw Object.assign(new Error("aborted"), { name: "AbortError" }); },
    askGptOss: async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); },
    askQwen: async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "aborted");
  if (outcome.kind === "aborted") assert.equal(outcome.creditsCharged, 1);
});
