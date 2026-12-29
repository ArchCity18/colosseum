/**
 * The document types Colosseum accepts everywhere a PDF was accepted:
 * Textbook Mode, the study-set generator, multiple-file batch, and the
 * Courses library. One pure definition shared by the browser picker,
 * batch validation, storage paths and the API routes, so a type can
 * never be accepted in one place and rejected in another.
 *
 * Teaching note: PPTX and XLSX are not exotic formats — both are a zip
 * archive of XML parts (Office Open XML). That is why conversion can
 * happen on our own server with node:zlib and no new dependency, and
 * why validation is "zip magic + the right main part inside", not just
 * trusting the file extension a student (or an attacker) typed.
 */

export const DOCUMENT_FILE_KINDS = ["pdf", "pptx", "xlsx"] as const;
export type DocumentFileKind = (typeof DOCUMENT_FILE_KINDS)[number];

export const DOCUMENT_MIME_TYPES: Record<DocumentFileKind, string> = {
  pdf: "application/pdf",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

/** Human label used in copy: "PDF", "PowerPoint (PPTX)", "Excel (XLSX)". */
export const DOCUMENT_KIND_LABELS: Record<DocumentFileKind, string> = {
  pdf: "PDF",
  pptx: "PowerPoint (PPTX)",
  xlsx: "Excel (XLSX)",
};

/** Short label for badges/buttons. */
export const DOCUMENT_KIND_SHORT: Record<DocumentFileKind, string> = {
  pdf: "PDF",
  pptx: "PPTX",
  xlsx: "XLSX",
};

/** What one unit of the document is called, for sizing tiers and copy. */
export const DOCUMENT_UNIT_LABELS: Record<DocumentFileKind, { singular: string; plural: string }> = {
  pdf: { singular: "page", plural: "pages" },
  pptx: { singular: "slide", plural: "slides" },
  xlsx: { singular: "sheet", plural: "sheets" },
};

/**
 * One size cap for every type: 50 MB, matching the storage bucket
 * (migration 0003, extended to Office types by 0024). Office files get
 * additional zip-bomb guards server-side (entry count, decompressed
 * size, compression ratio) because 50 MB of zip can expand far beyond
 * 50 MB of XML; a PDF cannot expand the same way in our extractor.
 */
export const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;

/** `accept` attribute for every document file picker. */
export const DOCUMENT_ACCEPT = [
  DOCUMENT_MIME_TYPES.pdf,
  DOCUMENT_MIME_TYPES.pptx,
  DOCUMENT_MIME_TYPES.xlsx,
  ".pdf",
  ".pptx",
  ".xlsx",
].join(",");

export const DOCUMENT_FORMATS_COPY = "PDF, PowerPoint (PPTX) or Excel (XLSX) · up to 50 MB each";

/** Macro-enabled Office types are never accepted: macros never run here. */
const MACRO_EXTENSIONS = [".pptm", ".xlsm", ".xlsb", ".ppsm", ".potm", ".xltm", ".docm"];

export function documentKindFromName(name: string): DocumentFileKind | null {
  const lower = name.trim().toLowerCase();
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".pptx")) return "pptx";
  if (lower.endsWith(".xlsx")) return "xlsx";
  return null;
}

export function isMacroDocumentName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return MACRO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function isSupportedDocumentName(name: string): boolean {
  return documentKindFromName(name) !== null;
}

/**
 * Extension + MIME agreement. Browsers sometimes report an empty or
 * generic type for Office files (especially on Android), so an absent
 * or octet-stream type is tolerated and the server magic check is the
 * authority; a *contradicting* type (a .pptx claiming to be a PDF) is
 * rejected up front with a clear reason.
 */
export function validateDocumentCandidate(file: { name: string; size: number; type?: string }): string | null {
  if (isMacroDocumentName(file.name)) {
    return "Macro-enabled Office files (.pptm/.xlsm) aren’t accepted — save as .pptx or .xlsx first. Colosseum never runs macros.";
  }
  const kind = documentKindFromName(file.name);
  if (!kind) return "Not a PDF, PowerPoint (.pptx) or Excel (.xlsx) file.";
  const type = (file.type ?? "").trim().toLowerCase();
  if (type && type !== "application/octet-stream" && type !== DOCUMENT_MIME_TYPES[kind]) {
    return `That file is named .${kind} but reports a different type (${type}). Re-save it as a real ${DOCUMENT_KIND_SHORT[kind]} and try again.`;
  }
  if (file.size <= 0) return "That file is empty.";
  if (file.size > MAX_DOCUMENT_BYTES) return "Larger than 50 MB.";
  return null;
}

/**
 * Cheap magic check the browser can do before upload: PDFs start with
 * %PDF-, Office files are zip archives (PK\x03\x04). The server repeats
 * this and additionally opens the zip to check the main part, so a
 * renamed zip cannot pass as a presentation.
 */
export function documentMagicMatches(kind: DocumentFileKind, header: Uint8Array): boolean {
  if (kind === "pdf") {
    return header.length >= 5 && new TextDecoder().decode(header.subarray(0, 5)) === "%PDF-";
  }
  return header.length >= 4 && header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04;
}

export function documentMagicError(kind: DocumentFileKind): string {
  return kind === "pdf"
    ? "doesn’t look like a valid PDF."
    : `doesn’t look like a valid ${DOCUMENT_KIND_SHORT[kind]} file (Office files are zip archives; this one isn’t).`;
}

/** Storage paths are only ever "<own-user-id>/<file>.(pdf|pptx|xlsx)". */
export function isOwnDocumentPathForKinds(path: string, userId: string): boolean {
  return (
    path.startsWith(`${userId}/`) &&
    !path.includes("..") &&
    !path.slice(userId.length + 1).includes("/") &&
    isSupportedDocumentName(path)
  );
}
