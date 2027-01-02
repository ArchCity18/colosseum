import { GoogleGenAI } from "@google/genai";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { consumeAiRequestUnits, refundAiRequestUnits } from "@/lib/ai-rate-limit";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { logServerEvent, reportServerError } from "@/lib/observability";
import { withModelFallback } from "@/lib/gemini";
import { askGeminiText, runAssistantCouncil } from "@/lib/assistant-server";
import { accountCreditLimitBody, isProviderRateLimit, providerRateLimitBody } from "@/lib/ai-credits";
import { assistantCodeInstruction, isProgrammeId, type ProgrammeSelection } from "@/lib/programme";
import { assistantModeInstruction, parseAssistantStudyMode } from "@/lib/learning";
import {
  confidenceBand,
  confidenceWarning,
  estimateImageTokens,
  estimateTextTokens,
  parseVisionExtraction,
  photoRouteDecision,
  tokenComparison,
  VISION_EXTRACTION_INSTRUCTION,
} from "@/lib/document-markdown";
import {
  API_BODY_CAPS, API_ROUTE_BUDGETS_MS, bodyTooLargeBody, createRouteDeadline,
  deadlineFailureBody,
  readJsonBody, providerGate, ExtractionBusyError, extractionBusyBody, type RouteDeadline,
} from "@/lib/api-reliability";
import {
  claimDurableIdempotency, hashIdempotencyContent, hashIdempotencyPayload,
  idempotencyKeyRefusal, idempotencyRefusal, type IdempotencyOutcome,
} from "@/lib/durable-idempotency";
import { validatePhotoHeader } from "@/lib/image-dimensions";

export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * Photo input to the assistant, markdown-first.
 *
 * Sequence: charge once (single 1 / council 3 assistant credits,
 * vision included) -> Gemini vision converts the photo to canonical
 * markdown ONCE (classifying 2D material into its native structure)
 * -> confidence gate -> the answer is generated from the markdown
 * text. Council members reason over that markdown; the photo itself
 * never goes to Groq/Qwen, and council-over-markdown needs the
 * student's explicit consent tick. Single mode is Gemini-only (no
 * Groq fallback) for the same reason.
 *
 * Failure prices: vision failure refunds everything (nothing was
 * delivered); unusable confidence refunds down to the 1-credit gate
 * and returns the markdown with a re-send prompt instead of an
 * answer taught from a misread diagram.
 */

const MAX_IMAGE_BASE64_CHARS = 3_500_000; // ~2.6 MB decoded; client compresses to <=1600px JPEG
const VISION_TIMEOUT_MS = 45_000;

const requestSchema = z.object({
  image: z.object({
    data: z.string().min(100).max(MAX_IMAGE_BASE64_CHARS),
    mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
    width: z.number().int().min(1).max(20000),
    height: z.number().int().min(1).max(20000),
  }),
  question: z.string().trim().max(3000).optional().default(""),
  history: z.array(z.object({
    role: z.enum(["user", "model"]),
    content: z.string().trim().min(1).max(3000),
  })).max(6).optional().default([]),
  programme: z.object({
    id: z.string().refine(isProgrammeId),
    customLabel: z.string().trim().max(120).optional(),
  }).optional(),
  council: z.boolean().optional().default(false),
  councilMarkdownConsent: z.boolean().optional().default(false),
  studyMode: z.enum(["normal", "try-first", "explain-back"]).optional().default("normal"),
});

const visionOutputSchema = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["text", "handwriting", "circuit", "graph", "flowchart", "table", "geometry", "equation", "mixed"] },
    confidence: { type: "number" },
    markdown: { type: "string" },
    structured: { type: "string" },
    warnings: { type: "array", items: { type: "string" } },
  },
  required: ["kind", "confidence", "markdown", "structured", "warnings"],
  additionalProperties: false,
};

function hasImageSignature(base64: string, mimeType: string): boolean {
  const header = Buffer.from(base64.slice(0, 64), "base64");
  if (mimeType === "image/jpeg") return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  if (mimeType === "image/png") return header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return header.subarray(0, 4).toString("latin1") === "RIFF" && header.subarray(8, 12).toString("latin1") === "WEBP";
}

const SYSTEM_INSTRUCTION = "You are Colosseum’s study tutor. Help the student understand and practice academic ideas with clear, age-appropriate explanations. Break difficult topics into steps, ask guiding questions when useful, and encourage the student to do their own work. Be supportive and respectful. The student attached a photo; you are reading its markdown extraction, including any structured block (netlist, data table, Mermaid edges, coordinates). If the extraction looks ambiguous, say what is uncertain instead of inventing details. Do not claim to have seen course files, grades, or school records beyond this extraction. If unsure, say so.";

async function handlePost(request: NextRequest, deadline: RouteDeadline) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json({ error: "This request couldn’t be verified. Refresh and try again." }, { status: 403 });
  }
  const keyRefusal = idempotencyKeyRefusal(request.headers.get("idempotency-key"));
  if (keyRefusal) return NextResponse.json(keyRefusal.body, { status: keyRefusal.status });
  const supabase = await createClient(request);
  if (!supabase) return NextResponse.json({ error: "Sign-in service is not configured." }, { status: 503 });
  const { data: authData, error: authError } = await supabase.auth.getUser();
  if (authError || !authData.user) return NextResponse.json({ error: "Please sign in again to use the study assistant." }, { status: 401 });
  if (requestBearerNeedsMfa(request, authData.user)) {
    return NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 });
  }
  const read = await readJsonBody(request, API_BODY_CAPS.assistantPhoto, deadline.signal);
  if (!read.ok) {
    if (read.kind === "too_large") {
      return NextResponse.json(
        bodyTooLargeBody("That photo is too large. Retake it or choose a smaller image.", read.maxBytes),
        { status: 413 });
    }
    return NextResponse.json({ error: "The photo wasn’t readable. Please try again." }, { status: 400 });
  }
  const raw: unknown = read.value;
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ error: "Attach one JPG, PNG or WebP photo and a short question." }, { status: 400 });
  const input = parsed.data;

  if (!/^[A-Za-z0-9+/=\s]+$/.test(input.image.data) || !hasImageSignature(input.image.data, input.image.mimeType)) {
    return NextResponse.json({ error: "That file doesn’t look like a valid photo. Choose a JPG, PNG or WebP image." }, { status: 400 });
  }
  // Actual header dimensions + pixel cap, verified BEFORE charging:
  // claimed width/height alone would allow a decompression bomb.
  const headerBytes = Buffer.from(input.image.data.slice(0, 400_000), "base64");
  const header = validatePhotoHeader(headerBytes, input.image.mimeType, {
    width: input.image.width,
    height: input.image.height,
  });
  if (!header.ok) return NextResponse.json({ error: header.error }, { status: 400 });

  const route = photoRouteDecision({ council: input.council, councilMarkdownConsent: input.councilMarkdownConsent });
  if (!route.ok) return NextResponse.json({ error: route.error }, { status: 400 });

  const geminiApiKey = process.env.GEMINI_API_KEY;
  const groqApiKey = process.env.GROQ_API_KEY;
  if (!geminiApiKey) return NextResponse.json({ error: "Photo questions need Gemini, which is not configured yet." }, { status: 503 });
  if (input.council && !groqApiKey) {
    return NextResponse.json(
      { error: "AI Council isn't available right now because one of its models isn't configured. Turn AI Council off to ask with a single model." },
      { status: 503 },
    );
  }

  const claim = await claimDurableIdempotency(
    supabase, "assistant-photo", request.headers.get("idempotency-key"),
    hashIdempotencyPayload("assistant-photo", {
      // Hash of the image bytes only; the photo itself is never stored.
      imageHash: hashIdempotencyContent(Buffer.from(input.image.data, "base64")),
      mimeType: input.image.mimeType,
      width: input.image.width,
      height: input.image.height,
      question: input.question,
      history: input.history,
      programme: input.programme ?? null,
      council: input.council,
      councilMarkdownConsent: input.councilMarkdownConsent,
      studyMode: input.studyMode,
    }));
  const idempotencyBlock = idempotencyRefusal(claim);
  if (idempotencyBlock) {
    return NextResponse.json(idempotencyBlock.body, { status: idempotencyBlock.status });
  }
  const settleClaim = async (
    outcome: IdempotencyOutcome, status?: number, code?: string,
    netCreditsCharged?: number,
  ) => {
    if (claim.state === "claimed") {
      await claim.settle(outcome, { status, code, netCreditsCharged });
    }
  };
  if (deadline.signal.aborted) {
    await settleClaim("released", undefined, "aborted_before_charge", 0);
    const failure = deadlineFailureBody(deadline, "Nothing was charged.");
    return NextResponse.json(failure.body, { status: failure.status });
  }
  const price = input.council ? 3 : 1;
  const charge = await consumeAiRequestUnits(supabase, "assistant", price);
  if (claim.state === "claimed") claim.bindReservation(charge.reservationId);
  if (charge.result === "unavailable") { await settleClaim("released", 503, "charge_unavailable", 0); return NextResponse.json({ error: "The assistant is temporarily unavailable. Please try again shortly." }, { status: 503 }); }
  if (charge.result === "limited") { await settleClaim("released", 429, "credit_limited", 0); return NextResponse.json(accountCreditLimitBody("study-assistant credits"), { status: 429 }); }
  let creditsCharged = charge.charged;
  const refundDownTo = async (net: number) => {
    if (creditsCharged > net) {
      creditsCharged -= await refundAiRequestUnits(supabase, "assistant", creditsCharged - net, charge.reservationId);
    }
  };

  // --- Vision pass: photo -> canonical markdown (Gemini only). ---
  let extraction;
  try {
    const ai = new GoogleGenAI({
      apiKey: geminiApiKey,
      httpOptions: { timeout: deadline.attemptTimeoutMs(VISION_TIMEOUT_MS) },
    });
    const result = await withModelFallback((model) => ai.models.generateContent({
      model,
      contents: [
        VISION_EXTRACTION_INSTRUCTION,
        { inlineData: { data: input.image.data, mimeType: input.image.mimeType } },
      ],
      config: {
        responseMimeType: "application/json",
        responseSchema: visionOutputSchema,
        abortSignal: deadline.signal,
      },
    }), deadline.signal);
    extraction = parseVisionExtraction(JSON.parse(result.text || "{}"));
    if (!extraction) throw Object.assign(new Error("Vision returned no usable markdown"), { status: 502 });
  } catch (error) {
    await refundDownTo(0);
    await settleClaim(
      creditsCharged === 0 ? "released" : "failed_charge_stands",
      undefined, "vision_failed", creditsCharged);
    if (deadline.signal.aborted) {
      const failure = deadlineFailureBody(
        deadline,
        creditsCharged === 0
          ? "Your credit was refunded."
          : `${creditsCharged} assistant credit${creditsCharged === 1 ? "" : "s"} could not be refunded.`,
      );
      return NextResponse.json({ ...failure.body, creditsCharged }, { status: failure.status });
    }
    const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : null;
    void reportServerError("assistant_photo.vision_failed", error, { route: "/api/assistant/photo", status });
    if (isProviderRateLimit(error)) {
      // Vision failure refunds everything; report only what landed.
      return NextResponse.json(
        {
          ...providerRateLimitBody(
            creditsCharged === 0
              ? "Your credit for this attempt was refunded."
              : `${creditsCharged} assistant credit${creditsCharged === 1 ? "" : "s"} could not be refunded for this attempt.`),
          creditsCharged,
        },
        { status: 429 },
      );
    }
    return NextResponse.json(
      { error: "Colosseum couldn’t read that photo right now. Your credit was refunded — try again, or retake it closer and straighter.", creditsCharged },
      { status: 502 },
    );
  }

  const sourceTokenEstimate = estimateImageTokens(input.image.width, input.image.height);
  const comparison = tokenComparison(extraction.markdown, sourceTokenEstimate);
  const extractionPayload = {
    markdown: extraction.markdown,
    kind: extraction.kind,
    confidence: extraction.confidence,
    confidenceBand: confidenceBand(extraction.confidence),
    warning: confidenceWarning(extraction.confidence),
    warnings: extraction.warnings,
    tokenEstimate: estimateTextTokens(extraction.markdown),
    sourceTokenEstimate,
    tokenComparison: comparison,
  };
  logServerEvent("info", "assistant_photo.extracted", {
    route: "/api/assistant/photo",
    kind: extraction.kind,
    confidence: extraction.confidence,
    council: input.council,
    markdownTokens: comparison.markdownTokens,
    sourceTokens: comparison.sourceTokens,
  });

  // --- Confidence gate: do not teach from an unreadable diagram. ---
  if (confidenceBand(extraction.confidence) === "unusable") {
    await refundDownTo(1);
    await settleClaim("partial_charge_stands", 422, "confidence_gate", creditsCharged);
    return NextResponse.json(
      {
        error: "This photo couldn’t be read reliably enough to answer from. Check the markdown below, then re-send a clearer, closer, well-lit photo.",
        gated: true,
        extraction: extractionPayload,
        creditsCharged,
      },
      { status: 422, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const question = input.question || "Explain what is in this photo and help me understand it.";
  const programme: ProgrammeSelection | null = input.programme
    ? { id: input.programme.id as ProgrammeSelection["id"], customLabel: input.programme.customLabel }
    : null;
  const systemInstruction = [
    SYSTEM_INSTRUCTION,
    assistantCodeInstruction(programme),
    assistantModeInstruction(parseAssistantStudyMode(input.studyMode)),
  ].filter(Boolean).join(" ");
  const messages = [
    ...input.history,
    {
      role: "user" as const,
      content: `Markdown extracted from my photo (${extraction.kind}, confidence ${Math.round(extraction.confidence * 100)}%):\n\n${extraction.markdown}\n\nMy question: ${question}`,
    },
  ];

  if (input.council) {
    const outcome = await runAssistantCouncil({
      supabase,
      geminiApiKey,
      groqApiKey: groqApiKey as string,
      messages,
      systemInstruction,
      precharged: charge,
      signal: deadline.signal,
      abortGateCredits: 1,
    });
    if (outcome.kind === "aborted") {
      // Markdown was delivered; the 1-credit gate stands.
      await settleClaim("partial_charge_stands", undefined, "aborted", outcome.creditsCharged);
      const failure = deadlineFailureBody(
        deadline, "The markdown from your photo is below, and the 1-credit gate stands.");
      return NextResponse.json(
        { ...failure.body, extraction: extractionPayload, creditsCharged: outcome.creditsCharged },
        { status: failure.status, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    if (outcome.kind !== "ok") {
      await settleClaim("partial_charge_stands", undefined, "council_failed", 1);
      // runCouncil already refunded down to the gate on member failure;
      // limited/unavailable cannot happen with a pre-charge, but stay honest.
      void reportServerError("assistant_photo.council_failed", null, { route: "/api/assistant/photo", kind: outcome.kind });
      if (outcome.kind === "all-members-failed" && outcome.providerRateLimited) {
        return NextResponse.json(
          {
            ...providerRateLimitBody("The markdown from your photo is below. The council was refunded down to the 1-credit gate, so 1 assistant credit stands for this attempt."),
            extraction: extractionPayload,
            creditsCharged: 1,
          },
          { status: 429, headers: { "Cache-Control": "private, no-store" } },
        );
      }
      return NextResponse.json(
        {
          error: "The AI Council couldn’t reply right now. The markdown from your photo is below — correct it if needed and ask again, or turn Council off.",
          extraction: extractionPayload,
          creditsCharged: 1,
        },
        { status: 502, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    await settleClaim(
      outcome.result.council.creditsCharged < price
        ? "partial_charge_stands" : "delivered",
      200, "ok", outcome.result.council.creditsCharged);
    return NextResponse.json(
      { answer: outcome.result.answer, council: outcome.result.council, extraction: extractionPayload, creditsCharged: outcome.result.council.creditsCharged },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  }

  try {
    const answer = await askGeminiText(
      geminiApiKey, messages, systemInstruction, deadline.signal,
      deadline.attemptTimeoutMs(25_000));
    await settleClaim("delivered", 200, "ok", creditsCharged);
    return NextResponse.json(
      { answer, extraction: extractionPayload, creditsCharged },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    // Markdown delivered; gate stands per existing pricing.
    await settleClaim("partial_charge_stands", undefined, "answer_failed", creditsCharged);
    const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : null;
    void reportServerError("assistant_photo.answer_failed", error, { route: "/api/assistant/photo", status });
    if (deadline.signal.aborted) {
      const failure = deadlineFailureBody(
        deadline, "The markdown from your photo is below, and the 1 assistant credit stands.");
      return NextResponse.json(
        { ...failure.body, extraction: extractionPayload, creditsCharged },
        { status: failure.status, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    // The markdown was delivered and is reusable, so the 1-credit gate
    // stands; no Groq fallback — markdown stays Gemini-only in single mode.
    if (isProviderRateLimit(error)) {
      return NextResponse.json(
        {
          ...providerRateLimitBody("Your photo was converted to markdown below, and the 1 assistant credit for this attempt stands."),
          extraction: extractionPayload,
          creditsCharged,
        },
        { status: 429, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    return NextResponse.json(
      {
        error: "Your photo was converted to markdown below, but the answer couldn’t be generated. Ask again from the markdown, or try in a moment.",
        extraction: extractionPayload,
        creditsCharged,
      },
      { status: 502, headers: { "Cache-Control": "private, no-store" } },
    );
  }
}

export async function POST(request: NextRequest) {
  const deadline = createRouteDeadline(request.signal, API_ROUTE_BUDGETS_MS.assistantPhoto);
  let release: (() => void) | undefined;
  try {
    release = await providerGate().acquire("provider", deadline.signal);
    return await handlePost(request, deadline);
  } catch (error) {
    if (error instanceof ExtractionBusyError) {
      return NextResponse.json(extractionBusyBody(error), { status: error.status, headers: { "Retry-After": String(error.retryAfterSeconds) } });
    }
    const failure = deadlineFailureBody(deadline, "Nothing was charged.");
    return NextResponse.json(failure.body, { status: failure.status });
  } finally {
    release?.();
    deadline.dispose();
  }
}
