import { markdownQuality } from "./document-markdown";
import { documentKindFromName, MAX_DOCUMENT_BYTES, type DocumentFileKind } from "./document-types";
import { effectiveDocumentUnits, OfficeFormatError } from "./office-markdown-server";
import { extractOfficeMarkdownIsolated, ParserIsolationError } from "./parser-isolation-server";
import { DocumentBudgetError } from "./extraction-budget-server";

/**
 * Shared server-side document handling for generation routes
 * (/api/study-set, /api/textbook, /api/document-markdown).
 *
 * Privacy boundary, enforced here: library documents (PDF/PPTX/XLSX)
 * and their markdown go to Gemini only — never Groq/Qwen/DeepSeek.
 * Office originals are never uploaded to any model at all: generation
 * reads canonical markdown extracted on this server, and if that
 * markdown fails the quality gate the route refuses BEFORE charging
 * (honest fallback: correct the markdown in Courses, or use a PDF).
 * PDFs keep their pre-existing fallback of sending the PDF to Gemini.
 */

export type StoredDocumentRef = { kind: DocumentFileKind; storedName: string };

export function parseStoredDocumentPath(storagePath: string, userId: string): StoredDocumentRef | null {
  const userFolder = `${userId}/`;
  const storedName = storagePath.startsWith(userFolder) ? storagePath.slice(userFolder.length) : "";
  if (!storedName || storedName.includes("/") || !/^[A-Za-z0-9._-]+$/.test(storedName)) return null;
  const kind = documentKindFromName(storedName);
  return kind ? { kind, storedName } : null;
}

export function documentSizeError(size: number, kind: DocumentFileKind): string | null {
  if (size === 0) return `That saved ${kind.toUpperCase()} is empty.`;
  if (size > MAX_DOCUMENT_BYTES) return `That saved ${kind.toUpperCase()} is over the 50 MB limit.`;
  return null;
}

export type GenerationSource =
  | {
      ok: true;
      /** Markdown generation should read, when it passed the gate. */
      markdown: string | null;
      markdownConfidence: number;
      /** Sizing units (pages/slides/sheets, density-adjusted). */
      units: number;
      unitsEstimated: boolean;
      unitKind: "page" | "slide" | "sheet";
      warnings: string[];
    }
  | { ok: false; error: string; status: number };

/**
 * Decide what generation reads for one stored document.
 *
 * - PDF: client markdown when it passes the gate, else null (caller
 *   falls back to uploading the PDF to Gemini, as before).
 * - PPTX/XLSX: the package is opened and validated here (magic,
 *   content types, macros, zip guards) even when client markdown is
 *   supplied, so a renamed/macro file cannot sneak through. Edited
 *   client markdown that passes the gate wins (student corrections);
 *   otherwise the fresh server extraction is used. If neither passes,
 *   ok:false with a student-readable reason — caller must not charge.
 */
export async function generationSource(input: {
  kind: DocumentFileKind;
  bytes: Uint8Array;
  signal?: AbortSignal;
  clientMarkdown?: string;
  clientConfidence?: number;
  /** PDF page sizing from the existing PDF helpers. */
  pdfUnits?: number;
  pdfUnitsEstimated?: boolean;
}): Promise<GenerationSource> {
  const clientMarkdown = input.clientMarkdown?.trim() ?? "";
  const clientConfidence = input.clientConfidence ?? 0;
  const clientOk = clientMarkdown
    ? markdownQuality(clientMarkdown, clientConfidence).ok
    : false;

  if (input.kind === "pdf") {
    if (new TextDecoder().decode(input.bytes.subarray(0, 5)) !== "%PDF-") {
      return { ok: false, error: "That saved file doesn’t look like a valid PDF.", status: 400 };
    }
    return {
      ok: true,
      markdown: clientOk ? clientMarkdown : null,
      markdownConfidence: clientConfidence,
      units: input.pdfUnits ?? 1,
      unitsEstimated: input.pdfUnitsEstimated ?? true,
      unitKind: "page",
      warnings: [],
    };
  }

  let extraction;
  try {
    // Red-team Stage B: Office parsing runs in a killable worker,
    // never on the request thread; refusal stays pre-charge.
    extraction = await extractOfficeMarkdownIsolated(input.kind, input.bytes, { signal: input.signal });
  } catch (error) {
    if (error instanceof OfficeFormatError) return { ok: false, error: error.userMessage, status: 400 };
    if (error instanceof ParserIsolationError) return { ok: false, error: error.userMessage, status: error.status };
    // Budget refusal is pre-charge by construction: caller charges
    // only after generationSource returns ok.
    if (error instanceof DocumentBudgetError) return { ok: false, error: error.userMessage, status: 413 };
    throw error;
  }
  const markdown = clientOk ? clientMarkdown : extraction.quality.ok ? extraction.markdown : null;
  if (!markdown) {
    const reasons = extraction.quality.reasons.join("; ");
    return {
      ok: false,
      status: 422,
      error: `Colosseum couldn’t extract enough readable text from that ${input.kind.toUpperCase()} to generate from (${reasons}). Open Courses → Markdown to check and correct the extraction, add speaker notes or cell text, or upload a PDF version. No credits were charged.`,
    };
  }
  return {
    ok: true,
    markdown,
    markdownConfidence: clientOk ? clientConfidence : extraction.confidence,
    units: effectiveDocumentUnits(extraction.units, markdown.length),
    unitsEstimated: false,
    unitKind: extraction.unitKind,
    warnings: extraction.warnings,
  };
}
