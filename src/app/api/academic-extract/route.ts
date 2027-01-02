import { GoogleGenAI } from "@google/genai";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { consumeAiRequestUnits, refundAiRequestUnits } from "@/lib/ai-rate-limit";
import { isAllowedApiOrigin, requestBearerNeedsMfa } from "@/lib/api-auth";
import { reportServerError } from "@/lib/observability";
import { withModelFallback } from "@/lib/gemini";
import { parseTranscriptTextIsolated, ParserIsolationError } from "@/lib/parser-isolation-server";
import { accountCreditLimitBody, providerRateLimitBody } from "@/lib/ai-credits";
import {
  API_BODY_CAPS, API_ROUTE_BUDGETS_MS, bodyTooLargeBody, createRouteDeadline,
  deadlineFailureBody, transcriptGate, ExtractionBusyError, extractionBusyBody,
  readFormDataBody, type RouteDeadline,
} from "@/lib/api-reliability";
import {
  claimDurableIdempotency, hashIdempotencyContent, hashIdempotencyPayload,
  idempotencyKeyRefusal, idempotencyRefusal, type IdempotencyOutcome,
} from "@/lib/durable-idempotency";

export const runtime = "nodejs";
export const maxDuration = 120;

const maxBytes = 15 * 1024 * 1024;
const allowedMimeTypes = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "text/csv",
  "text/plain",
]);

const extractedRowSchema = z.object({
  term: z.string().trim().min(1).max(80).default("Fall 2026"),
  code: z.string().trim().max(30).default(""),
  course: z.string().trim().min(1).max(160),
  credits: z.number().positive().max(30),
  grade: z.string().trim().min(1).max(12),
  points: z.number().min(0).max(1000),
  confidence: z.enum(["high", "medium", "low"]).default("medium"),
});

const responseSchema = z.object({
  rows: z.array(extractedRowSchema).max(60),
});

const geminiOutputSchema = {
  type: "object",
  properties: {
    rows: {
      type: "array",
      items: {
        type: "object",
        properties: {
          term: { type: "string" },
          code: { type: "string" },
          course: { type: "string" },
          credits: { type: "number" },
          grade: { type: "string" },
          points: { type: "number" },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
        },
        required: ["term", "code", "course", "credits", "grade", "points", "confidence"],
        additionalProperties: false,
      },
    },
  },
  required: ["rows"],
  additionalProperties: false,
};

/** Verify the file signature instead of trusting its name or declared type. */
async function hasValidSignature(file: File, mimeType: string): Promise<boolean> {
  const header = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const startsWith = (bytes: number[]) => bytes.every((byte, index) => header[index] === byte);
  switch (mimeType) {
    case "application/pdf":
      return new TextDecoder().decode(header.subarray(0, 5)) === "%PDF-";
    case "image/png":
      return startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/jpeg":
      return startsWith([0xff, 0xd8, 0xff]);
    case "image/webp":
      return new TextDecoder().decode(header.subarray(0, 4)) === "RIFF" &&
        new TextDecoder().decode(header.subarray(8, 12)) === "WEBP";
    default:
      return true;
  }
}

async function handlePost(request: NextRequest, deadline: RouteDeadline) {
  if (!isAllowedApiOrigin(request)) {
    return NextResponse.json(
      { error: "This request could not be verified. Refresh and try again." },
      { status: 403 }
    );
  }
  const keyRefusal = idempotencyKeyRefusal(request.headers.get("idempotency-key"));
  if (keyRefusal) return NextResponse.json(keyRefusal.body, { status: keyRefusal.status });

  const supabase = await createClient(request);
  if (!supabase) {
    return NextResponse.json({ error: "Transcript extraction is not configured on this deployment." }, { status: 503 });
  }
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();
  if (authError || !user) {
    return NextResponse.json({ error: "Please sign in before uploading a transcript." }, { status: 401 });
  }
  if (requestBearerNeedsMfa(request, user)) {
    return NextResponse.json({ error: "Complete your two-step verification first." }, { status: 403 });
  }

  const read = await readFormDataBody(request, API_BODY_CAPS.academicExtract, deadline.signal);
  if (!read.ok) {
    if (read.kind === "too_large") {
      return NextResponse.json(
        bodyTooLargeBody("Transcript files can be up to 15 MB.", read.maxBytes),
        { status: 413 });
    }
    return NextResponse.json({ error: "The upload could not be read. Choose a PDF, image, CSV, or text file and try again." }, { status: 400 });
  }
  const formData: FormData = read.value;
  const file = formData.get("file");
  const pastedText = String(formData.get("text") || "").trim();
  const defaultTerm = String(formData.get("defaultTerm") || "Current term").trim().slice(0, 80) || "Current term";
  const scaleRaw = Number(formData.get("scaleMax") || 4);
  const scaleMax = Number.isFinite(scaleRaw) && scaleRaw > 0 && scaleRaw <= 1000 ? scaleRaw : 4;

  if (!(file instanceof File) && !pastedText) {
    return NextResponse.json(
      { error: "Upload a transcript file (PDF, PNG, JPG, CSV) or paste transcript text." },
      { status: 400 }
    );
  }
  if (file instanceof File && pastedText) {
    return NextResponse.json({ error: "Upload a file or paste transcript text, not both at once." }, { status: 400 });
  }
  if (pastedText.length > 12000) {
    return NextResponse.json({ error: "Pasted transcript text must be 12,000 characters or less." }, { status: 400 });
  }

  let validatedMimeType = "";
  if (file instanceof File) {
    if (file.size > maxBytes) {
      return NextResponse.json({ error: "File exceeds the 15 MB limit." }, { status: 400 });
    }
    const extensionMimeTypes: Record<string, string> = {
      pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
      webp: "image/webp", csv: "text/csv", txt: "text/plain",
    };
    const extension = file.name.split(".").pop()?.toLowerCase() || "";
    const mimeType = allowedMimeTypes.has(file.type) ? file.type : extensionMimeTypes[extension] || "";
    if (!allowedMimeTypes.has(mimeType)) {
      return NextResponse.json(
        { error: "Unsupported file type. Use PDF, PNG, JPG, WEBP, CSV, or TXT." },
        { status: 400 }
      );
    }

    if (!(await hasValidSignature(file, mimeType))) {
      return NextResponse.json(
        { error: "That file does not match its type. Choose a valid PDF, PNG, JPG, WEBP, CSV, or TXT file." },
        { status: 400 }
      );
    }
    validatedMimeType = mimeType;

    if (mimeType === "text/csv" || mimeType === "text/plain") {
      if (file.size > 1024 * 1024) {
        return NextResponse.json({ error: "Transcript text files can be up to 1 MB. Split the file or paste the relevant terms." }, { status: 413 });
      }
      const text = await file.text();
      const parsedRows = (await parseTranscriptTextIsolated(text, defaultTerm, { signal: deadline.signal })).filter((row) => row.points <= scaleMax);
      if (parsedRows.length > 0) {
        return NextResponse.json({
          rows: parsedRows,
          note: "Parsed locally from your transcript table. Review every row before saving.",
        });
      }
    }
  } else if (pastedText) {
    // Structured lines are parsed on this server and never sent to Gemini.
    const parsedRows = (await parseTranscriptTextIsolated(pastedText, defaultTerm, { signal: deadline.signal })).filter((row) => row.points <= scaleMax);
    if (parsedRows.length > 0) {
      return NextResponse.json({
        rows: parsedRows,
        note: "Parsed locally from your pasted transcript — it was not sent to any AI service. Review every row before saving.",
      });
    }
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      {
        error:
          "Document OCR requires GEMINI_API_KEY to be configured on the server. You can still upload a CSV or enter courses manually.",
      },
      { status: 503 }
    );
  }

  // Payload-bound claim: hash of the file bytes / pasted text only;
  // transcript content itself never reaches the database. (The free
  // local-parse paths above return before claiming: no charge, and
  // the mandatory-key check at the top already ran.)
  const contentHash = file instanceof File
    ? hashIdempotencyContent(new Uint8Array(await file.arrayBuffer()))
    : hashIdempotencyContent(pastedText);
  const claim = await claimDurableIdempotency(
    supabase, "academic-extract", request.headers.get("idempotency-key"),
    hashIdempotencyPayload("academic-extract", {
      contentHash,
      mimeType: validatedMimeType || null,
      defaultTerm,
      scaleMax,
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
  const charge = await consumeAiRequestUnits(supabase, "transcript_extract", 1);
  if (claim.state === "claimed") claim.bindReservation(charge.reservationId);
  if (charge.result === "unavailable") { await settleClaim("released", 503, "charge_unavailable", 0); return NextResponse.json({ error: "Transcript extraction is temporarily unavailable. Please try again shortly." }, { status: 503 }); }
  if (charge.result === "limited") { await settleClaim("released", 429, "credit_limited", 0); return NextResponse.json(accountCreditLimitBody("transcript extractions"), { status: 429 }); }

  try {
    const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: deadline.attemptTimeoutMs(45_000) } });
    const contents: Array<string | { inlineData: { data: string; mimeType: string } }> = [
      `Extract academic course results from this student transcript. Return JSON matching the schema.
For each course:
- term: semester/term name (default "${defaultTerm}" if not visible)
- code: course code if visible, otherwise ""
- course: course title
- credits: numeric credit hours (> 0)
- grade: letter or numeric grade shown
- points: numeric grade point value on a maximum scale of ${scaleMax}, only when explicitly shown or when the transcript clearly states its grading scale; if unavailable, use 0 and mark confidence "low" so the student can correct it.
- confidence: "high", "medium", or "low" based on legibility and whether the grading scale is explicit.
Never invent courses, grades, credits, or grade points that are not present or directly supported by a clearly stated scale.`,
    ];

    if (file instanceof File) {
      const buffer = Buffer.from(await file.arrayBuffer());
      contents.push({
        inlineData: {
          data: buffer.toString("base64"),
          mimeType: validatedMimeType || "application/pdf",
        },
      });
    } else if (pastedText) {
      contents.push(pastedText.slice(0, 12000));
    }

    const result = await withModelFallback((model) => ai.models.generateContent({
      model,
      contents,
      config: {
        responseMimeType: "application/json",
        responseSchema: geminiOutputSchema,
        abortSignal: deadline.signal,
      },
    }), deadline.signal);

    const json = JSON.parse(result.text || "{}");
    const validated = responseSchema.parse(json);
    const outOfScale = validated.rows.find((row) => row.points > scaleMax);
    if (outOfScale) {
      await settleClaim("failed_charge_stands", 422, "out_of_scale", 1);
      return NextResponse.json({ error: `Gemini returned a grade point above your ${scaleMax} point scale. Try structured text or review your grading settings.` }, { status: 422 });
    }
    await settleClaim("delivered", 200, "ok", 1);
    return NextResponse.json({
      rows: validated.rows,
      note: "Extracted automatically. Verify every grade, credit, and point value before saving.",
    });
  } catch (error) {
    const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : null;
    void reportServerError("academic_extract.failed", error, { route: "/api/academic-extract", status });
    if (deadline.signal.aborted) {
      const refunded = await refundAiRequestUnits(supabase, "transcript_extract", 1, charge.reservationId);
      await settleClaim(
        refunded > 0 ? "released" : "failed_charge_stands",
        undefined, "aborted", refunded > 0 ? 0 : 1);
      const failure = deadlineFailureBody(
        deadline,
        refunded > 0 ? "Your transcript extraction credit was refunded." : "The 1 transcript extraction for this attempt was used.",
      );
      return NextResponse.json(failure.body, { status: failure.status });
    }
    // Provider failure: the 1 extraction stands, key stays terminal.
    await settleClaim("failed_charge_stands", status ?? 422, "provider_error", 1);
    if (status === 429) {
      // Transcript extraction consumes 1 extraction up front, no refund.
      return NextResponse.json(
        providerRateLimitBody("The 1 transcript extraction for this attempt was used."),
        { status: 429 });
    }
    if (status === 503 || status === 504) {
      return NextResponse.json({ error: "The extraction service is busy right now. Please try again in a minute." }, { status: 503 });
    }
    return NextResponse.json(
      {
        error:
          "Could not extract structured courses from that document. Try a clearer image/PDF, a CSV file, or manual entry.",
      },
      { status: 422 }
    );
  }
}

export async function POST(request: NextRequest) {
  const deadline = createRouteDeadline(request.signal, API_ROUTE_BUDGETS_MS.academicExtract);
  let release: (() => void) | undefined;
  try {
    const gateClient = await createClient(request);
    const gateUser = gateClient ? (await gateClient.auth.getUser()).data.user : null;
    if (gateUser) release = await transcriptGate().acquire(gateUser.id, deadline.signal, { throttle: true });
    return await handlePost(request, deadline);
  } catch (error) {
    if (error instanceof ExtractionBusyError) {
      return NextResponse.json(extractionBusyBody(error), { status: error.status, headers: { "Retry-After": String(error.retryAfterSeconds) } });
    }
    if (error instanceof ParserIsolationError) {
      return NextResponse.json({ error: error.userMessage, code: error.code }, { status: error.status });
    }
    const failure = deadlineFailureBody(deadline, "Nothing was charged.");
    return NextResponse.json(failure.body, { status: failure.status });
  } finally {
    release?.();
    deadline.dispose();
  }
}
