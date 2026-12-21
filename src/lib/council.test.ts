import assert from "node:assert/strict";
import test from "node:test";
import {
  buildJudgePrompt,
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

function makeDeps(overrides: Partial<CouncilDeps> = {}): CouncilDeps & { consumed: () => number } {
  let credits = 0;
  const deps: CouncilDeps = {
    askGemini: async () => "Gemini answer",
    askGptOss: async () => "GPT-OSS answer",
    askQwen: async () => "Qwen answer",
    judge: async () => judgeJson(),
    consumeCredit: async (): Promise<AiLimitResult> => {
      credits += 1;
      return "allowed";
    },
    messages,
    systemInstruction: "Be a tutor.",
    qwenInParallel: false,
    ...overrides,
  };
  return Object.assign(deps, { consumed: () => credits });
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

test("one member failure returns the other answer charged 1 credit", async () => {
  const deps = makeDeps({
    askGptOss: async () => { throw Object.assign(new Error("busy"), { status: 503 }); },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.result.answer, "Gemini answer");
  assert.match(outcome.result.council.incomplete ?? "", /Council incomplete/);
  assert.equal(outcome.result.council.creditsCharged, 1);
  assert.equal(deps.consumed(), 1);
});

test("all members failing is an error outcome, charged only the gate", async () => {
  const deps = makeDeps({
    askGemini: async () => { throw new Error("down"); },
    askGptOss: async () => { throw new Error("down"); },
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

test("judge failure after retry returns member answers, no verdict", async () => {
  let judgeCalls = 0;
  const deps = makeDeps({
    judge: async () => { judgeCalls += 1; return "not json"; },
  });
  const outcome = await runCouncil(deps);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(judgeCalls, 2);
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
  assert.match(outcome.result.council.incomplete ?? "", /tiebreaker model was unavailable/);
});
