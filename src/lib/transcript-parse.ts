export type ParsedTranscriptRow = {
  term: string;
  code: string;
  course: string;
  credits: number;
  grade: string;
  points: number;
  confidence: "high" | "medium" | "low";
};

/**
 * Parses pasted transcript tables locally, including the common
 * Ghana university layout:
 *   CODE Title Level Sem Credit Mark Weighted Grade Remark
 * e.g. "PURC107 Communication Skills I 100 1 3 66 7.50 C+ Average"
 * Rows may be newline, tab, or plain-space separated, and the whole
 * table may arrive as one pasted paragraph. Grade points are derived
 * as weighted points / credits, never the weighted column itself.
 */
export function parseTranscriptTable(raw: string): ParsedTranscriptRow[] {
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return [];

  const rowPattern =
    /\b([A-Z]{2,6}\d{3}[A-Z]?)\s+(.+?)\s+(100|200|300|400|500|600|700)\s+([1-3])\s+(\d+(?:\.\d+)?)\s+(\d{1,3}(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+([A-F][+-]?)(?=\s|$)/g;

  const rows: ParsedTranscriptRow[] = [];
  for (const match of text.matchAll(rowPattern)) {
    const [, code, title, level, semester, creditRaw, markRaw, weightedRaw, grade] = match;
    const credits = Number(creditRaw);
    const mark = Number(markRaw);
    const weighted = Number(weightedRaw);
    if (!(credits > 0 && credits <= 30)) continue;
    if (!(mark >= 0 && mark <= 100)) continue;
    if (!(weighted >= 0)) continue;
    const points = Math.round((weighted / credits) * 100) / 100;
    const course = title.replace(/\s+/g, " ").trim();
    if (course.length < 2 || course.length > 160) continue;
    rows.push({
      term: `Level ${level} Sem ${semester}`,
      code,
      course,
      credits,
      grade,
      points,
      confidence: "high",
    });
  }
  return rows;
}

/**
 * Parses delimiter-separated lines:
 *   Term, Code, Course, Credits, Grade, Points
 *   Course, Credits, Grade, Points
 */
export function parseDelimitedTranscript(raw: string, defaultTerm: string): ParsedTranscriptRow[] {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const rows: ParsedTranscriptRow[] = [];
  for (const line of lines) {
    if (/^(term|semester|course|code)\b/i.test(line) && /,|\t/.test(line)) continue;
    const parts = line.split(/[\t,|]/).map((part) => part.trim());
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
    } else if (parts.length >= 4) {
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
  return rows;
}

export function parseTranscriptText(raw: string, defaultTerm: string): ParsedTranscriptRow[] {
  const tableRows = parseTranscriptTable(raw);
  if (tableRows.length > 0) return tableRows;
  return parseDelimitedTranscript(raw, defaultTerm);
}
