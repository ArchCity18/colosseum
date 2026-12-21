/**
 * Degree/programme awareness: a CS/IT student whose material involves
 * coding should get answers presented like an IDE — fenced, runnable code
 * with a language tag — while other programmes keep the plain style.
 * Rendering fenced code is universal; the programme only changes how
 * generation is instructed.
 */

export const PROGRAMMES = [
  { id: "computer-science", label: "Computer Science", technical: true },
  { id: "information-technology", label: "Information Technology", technical: true },
  { id: "software-engineering", label: "Software Engineering", technical: true },
  { id: "computer-engineering", label: "Computer Engineering", technical: true },
  { id: "other-engineering", label: "Other Engineering", technical: true },
  { id: "mathematics-statistics", label: "Mathematics / Statistics", technical: false },
  { id: "business", label: "Business", technical: false },
  { id: "health", label: "Health Sciences", technical: false },
  { id: "humanities-social-sciences", label: "Humanities / Social Sciences", technical: false },
  { id: "other", label: "Other", technical: false },
] as const;

export type ProgrammeId = (typeof PROGRAMMES)[number]["id"];

export type ProgrammeSelection = {
  id: ProgrammeId;
  /** Free-text programme name, only meaningful when id is "other". */
  customLabel?: string;
};

const PROGRAMME_IDS = new Set<string>(PROGRAMMES.map((programme) => programme.id));

export function isProgrammeId(value: unknown): value is ProgrammeId {
  return typeof value === "string" && PROGRAMME_IDS.has(value);
}

export function programmeLabel(selection: ProgrammeSelection | null | undefined): string | null {
  if (!selection) return null;
  if (selection.id === "other" && selection.customLabel?.trim()) return selection.customLabel.trim();
  return PROGRAMMES.find((programme) => programme.id === selection.id)?.label ?? null;
}

/**
 * Technical programmes get IDE-format code answers. A custom "Other"
 * programme counts as technical only when its name clearly says so
 * (e.g. "Data Science", "Cybersecurity", "Information Systems").
 */
export function isTechnicalProgramme(selection: ProgrammeSelection | null | undefined): boolean {
  if (!selection) return false;
  const known = PROGRAMMES.find((programme) => programme.id === selection.id);
  if (known?.technical) return true;
  if (selection.id === "other" && selection.customLabel) {
    return /(comput|software|information|data|cyber|network|program|developer|systems?|technology|\bict\b|\bai\b|machine learning)/i.test(
      selection.customLabel
    );
  }
  return false;
}

const IDE_CODE_RULES =
  "present every piece of code as a fenced code block with a language tag (for example ```c, ```java, ```python, ```sql), exactly as it would appear in an IDE: complete, runnable code in the language the material uses — not pseudocode, unless the material itself teaches pseudocode — with correct indentation preserved. Put explanation in plain text outside the code block, never as prose wrapped around code lines, and add the expected output in its own fenced block labelled ```output when the question asks what code produces. Use inline `code` formatting for identifiers, keywords, and short expressions. Do not force code into questions that are not about coding.";

/**
 * Extra generation instruction for study sets (flashcards/quizzes), or an
 * empty string when the programme is not technical / not set.
 */
export function studySetCodeInstruction(selection: ProgrammeSelection | null | undefined): string {
  if (!isTechnicalProgramme(selection)) return "";
  const label = programmeLabel(selection) ?? "a technical programme";
  return `The student is studying ${label}. When the document involves programming or code, ${IDE_CODE_RULES} This applies to flashcard backs, question prompts that show code, answer options that are code, and model answers: a coding answer must read like an editor window, with the reasoning after it.`;
}

/**
 * Extra system instruction for the study assistant, or an empty string
 * when the programme is not technical / not set.
 */
export function assistantCodeInstruction(selection: ProgrammeSelection | null | undefined): string {
  if (!isTechnicalProgramme(selection)) return "";
  const label = programmeLabel(selection) ?? "a technical programme";
  return `The student is studying ${label}. When their question involves programming or code, ${IDE_CODE_RULES} Walk through the code briefly after the block so they understand it, not just copy it.`;
}
