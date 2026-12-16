import { GoogleGenAI } from "@google/genai";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { consumeAiRequest } from "@/lib/ai-rate-limit";
import { isAllowedRequestOrigin } from "@/lib/app-origin";
import { withModelFallback } from "@/lib/gemini";

export const runtime = "nodejs";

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

function parseCsvOrTextLines(raw: string, defaultTerm: string) {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const rows: z.infer<typeof extractedRowSchema>[] = [];
  for (const line of lines) {
    // Skip header lines
    if (/^(term|semester|course|code)\b/i.test(line) && /,|\t/.test(line)) continue;
    const parts = line.split(/[\t,|]/).map((p) => p.trim());
    if (parts.length >= 4) {
      // Support: Term, Code, Course, Credits, Grade, Points OR Course, Credits, Grade, Points
      if (parts.length >= 6) {
        const credits = Number(parts[3]);
        const points = Number(parts[5]);
        if (Number.isFinite(credits) && credits > 0 && Number.isFinite(points) && points >= 0) {
          rows.push({
            term: parts[0] || defaultTerm,
            code: parts[1] || "",
            course: parts[2] || "Untitled course",
            credits,
            grade: parts[4] || "—",
            points,
            confidence: "medium",
          });
        }
      } else {
        const credits = Number(parts[1]);
        const points = Number(parts[3]);
        if (Number.isFinite(credits) && credits > 0 && Number.isFinite(points) && points >= 0) {
          rows.push({
            term: defaultTerm,
            code: "",
            course: parts[0] || "Untitled course",
            credits,
            grade: parts[2] || "—",
            points,
            confidence: "medium",
          });
        }
      }
    }
  }
  return rows;
}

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

export async function POST(request: NextRequest) {
  if (!isAllowedRequestOrigin(request)) {
    return NextResponse.json(
      { error: "This request could not be verified. Refresh and try again." },
      { status: 403 }
    );
  }

  const supabase = await createClient();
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

  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > maxBytes + 32 * 1024) {
    return NextResponse.json({ error: "Transcript files can be up to 15 MB." }, { status: 413 });
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json({ error: "The upload could not be read. Choose a PDF, image, CSV, or text file and try again." }, { status: 400 });
  }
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
      const text = await file.text();
      const parsedRows = parseCsvOrTextLines(text, defaultTerm).filter((row) => row.points <= scaleMax);
      if (parsedRows.length > 0) {
        return NextResponse.json({
          rows: parsedRows,
          note: "Extracted from tabular text. Review every row before saving.",
        });
      }
    }
  } else if (pastedText) {
    // Structured lines are parsed on this server and never sent to Gemini.
    const parsedRows = parseCsvOrTextLines(pastedText, defaultTerm).filter((row) => row.points <= scaleMax);
    if (parsedRows.length > 0) {
      return NextResponse.json({
        rows: parsedRows,
        note: "Parsed from structured lines on this server. Review every row before saving.",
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

  const limit = await consumeAiRequest(supabase, "transcript_extract");
  if (limit === "unavailable") return NextResponse.json({ error: "Transcript extraction is temporarily unavailable. Please try again shortly." }, { status: 503 });
  if (limit === "limited") return NextResponse.json({ error: "You’ve reached the transcript extraction hourly limit. Please try again later." }, { status: 429 });

  try {
    const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: 45_000 } });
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
      },
    }));

    const json = JSON.parse(result.text || "{}");
    const validated = responseSchema.parse(json);
    const outOfScale = validated.rows.find((row) => row.points > scaleMax);
    if (outOfScale) {
      return NextResponse.json({ error: `Gemini returned a grade point above your ${scaleMax} point scale. Try structured text or review your grading settings.` }, { status: 422 });
    }
    return NextResponse.json({
      rows: validated.rows,
      note: "Extracted automatically. Verify every grade, credit, and point value before saving.",
    });
  } catch (error) {
    const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : null;
    console.error("Transcript extraction failed", { name: error instanceof Error ? error.name : "UnknownError", status });
    if (status === 429) {
      return NextResponse.json({ error: "Transcript extraction has reached a temporary usage limit. Wait a little, then try again." }, { status: 429 });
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
