import { z } from "zod";
import {
  AcademicSettings,
  CourseStatus,
  DEFAULT_ACADEMIC_SETTINGS,
} from "./academic";
import { isProgrammeId, type ProgrammeSelection } from "./programme";
import { parseHistoryCollapsed, type LocalChat } from "./chat-history";
import { parseAssistantStudyMode, type AssistantStudyMode, type Confidence } from "./learning";
import { DOCUMENT_KINDS, MAX_DOCUMENT_MARKDOWN_CHARS, MAX_PHOTO_MARKDOWN_CHARS, type DocumentMarkdown } from "./document-markdown";
import { parseAgentMemory, type AgentMemory } from "./agent-memory";
import { parseGuideState, type GuideState } from "./eddy-guide";
export type { GuideState } from "./eddy-guide";
import type { AgentAuditEntry } from "./agent";
import { minimiseAuditDetail } from "./agent-approval";
export type { AgentMemory } from "./agent-memory";
export type { AgentAuditEntry } from "./agent";
export type { DocumentMarkdown } from "./document-markdown";
export type { AssistantStudyMode, Confidence } from "./learning";

export type { LocalChat, LocalChatMessage } from "./chat-history";

export type LocalGroup = {
  id: string;
  name: string;
  code: string;
  description: string;
  createdAt: string;
  inviteCode: string;
};
export type LocalTask = {
  id: string;
  title: string;
  course: string;
  dueAt: string;
  completed: boolean;
  createdAt: string;
  /** "eddy" only for tasks created from an approved Eddy proposal;
   *  pacing learning counts these and nothing else (Stage 4). */
  source?: "eddy" | "manual";
};
export type LocalCourse = {
  id: string;
  name: string;
  code: string;
  description: string;
  createdAt: string;
};
export type LocalResource = {
  id: string;
  name: string;
  course: string;
  fileName: string;
  size: number;
  createdAt: string;
};
export type FlashcardRating = "again" | "hard" | "good" | "easy";
export type LocalFlashcardReview = {
  rating: FlashcardRating;
  reviewedAt: string;
  nextReviewAt: string;
  intervalDays: number;
  confidence?: Confidence;
};
export type LocalDeck = {
  id: string;
  title: string;
  course: string;
  cards: {
    id: string;
    front: string;
    back: string;
    /** Subtopic for mastery learning (Stage 4), when generated. */
    topic?: string;
    review?: { intervalDays: number; nextReviewAt: string; ease?: number; reps?: number; lapses?: number; history: LocalFlashcardReview[] };
  }[];
  createdAt: string;
};
export type QuizFormat = "multiple-choice" | "essay";
export type LocalQuizQuestion = {
  prompt: string;
  options: string[];
  answer: number;
  /** Essay format: marking guide / model answer shown after submitting. */
  modelAnswer?: string;
  /** Examination marks for this question. */
  marks?: number;
  /** Case-study questions open with a scenario; older quizzes have no kind. */
  kind?: "case-study" | "direct";
  /** Subtopic for mastery learning (Stage 4), when generated. */
  topic?: string;
  /** Origin course for mixed-review questions (Stage 4). */
  course?: string;
};
export type LocalQuiz = {
  id: string;
  title: string;
  course: string;
  format?: QuizFormat;
  questions: LocalQuizQuestion[];
  createdAt: string;
};
export type LocalResult = {
  id: string;
  term: string;
  code?: string;
  course: string;
  credits: number;
  grade: string;
  points: number;
  status?: CourseStatus;
  verified?: boolean;
  source?: "manual" | "transcript" | "account";
  forceExcluded?: boolean;
  createdAt: string;
};
export type LocalTextbook = {
  id: string;
  title: string;
  course: string;
  chapter: import("./textbook").TextbookChapter;
  sourcePages?: number;
  createdAt: string;
};
export type WorkspaceData = {
  /** Assistant chat history; synced to the account, cached per browser. */
  chats: LocalChat[];
  textbooks: LocalTextbook[];
  groups: LocalGroup[];
  tasks: LocalTask[];
  courses: LocalCourse[];
  resources: LocalResource[];
  decks: LocalDeck[];
  quizzes: LocalQuiz[];
  results: LocalResult[];
  academicSettings?: AcademicSettings;
  /** Degree programme, e.g. Computer Science — drives IDE-format code answers. */
  programme?: ProgrammeSelection;
  /** Whether the assistant chat-history sidebar is pushed back on desktop. */
  assistantHistoryCollapsed?: boolean;
  /** Assistant study mode: normal, try-first, or explain-it-back. */
  assistantStudyMode?: AssistantStudyMode;
  /**
   * Course assignment + display name for PDFs in the private library,
   * plus each document's canonical markdown (document-to-markdown
   * pipeline). Synced in the existing documentMeta section, so no new
   * migration; payload shape change bumps sync schema to v2.
   */
  documentMeta?: { path: string; course: string; displayName?: string; markdown?: DocumentMarkdown }[];
  /** Confidence-calibration log from quizzes/flashcards (synced). */
  confidenceLog?: { confidence: Confidence; correct: boolean; at: string }[];
  /** Agent self-learning memory, consent-gated (synced, schema v4). */
  agentMemory?: AgentMemory;
  /** Agent audit log: actions/costs/approvals, no content (synced). */
  agentAudit?: AgentAuditEntry[];
  /** Eddy welcome-tour state, remembered per account (synced, schema v5). */
  guideState?: GuideState;
};

const OWNER_KEY = "colosseum.local-workspace.owner.v1";
const LEGACY_KEY = "colosseum.local-workspace.v1";
const KEY_PREFIX = "colosseum.local-workspace.v2";
const QUARANTINE_PREFIX = "colosseum.local-workspace.quarantine.v1";
const BACKUP_PREFIX = "colosseum.local-workspace.backup.v1";
const INTENTIONAL_CLEAR_PREFIX = "colosseum.local-workspace.intentional-clear.v1";

/**
 * Local caps that also bound what syncs. When a cap trims, the
 * trimmed items are removed on other devices too (tombstones), so
 * Settings states these ceilings plainly instead of letting them
 * bite silently. Chats: MAX_STORED_CHATS in chat-history.ts.
 */
export const MAX_DOCUMENT_META_ITEMS = 500;
export const MAX_CONFIDENCE_LOG_ITEMS = 500;
export const MAX_AGENT_AUDIT_ITEMS = 200;
export const WORKSPACE_EVENT = "colosseum:workspace";

const stringField = z.string().max(10_000);
const idField = z.string().min(1).max(200);
const dateField = z.string().max(100);

const localGroupSchema = z.object({
  id: idField, name: stringField, code: stringField, description: stringField,
  createdAt: dateField, inviteCode: stringField,
});
const localTaskSchema = z.object({
  id: idField, title: stringField, course: stringField, dueAt: dateField,
  completed: z.boolean(), createdAt: dateField,
  source: z.enum(["eddy", "manual"]).optional(),
});
const localCourseSchema = z.object({
  id: idField, name: stringField, code: stringField, description: stringField, createdAt: dateField,
});
const localResourceSchema = z.object({
  id: idField, name: stringField, course: stringField, fileName: stringField,
  size: z.number().finite().min(0), createdAt: dateField,
});
const flashcardReviewSchema = z.object({
  rating: z.enum(["again", "hard", "good", "easy"]), reviewedAt: dateField,
  confidence: z.enum(["guessing", "fairly-sure", "certain"]).optional(),
  nextReviewAt: dateField, intervalDays: z.number().finite().min(0).max(36_500),
});
const localDeckSchema = z.object({
  id: idField, title: stringField, course: stringField, createdAt: dateField,
  cards: z.array(z.object({
    id: idField, front: stringField, back: stringField,
    topic: z.string().max(160).optional(),
    review: z.object({
      intervalDays: z.number().finite().min(0).max(36_500),
      nextReviewAt: dateField,
      ease: z.number().finite().min(1).max(3).optional(),
      reps: z.number().int().min(0).max(100_000).optional(),
      lapses: z.number().int().min(0).max(100_000).optional(),
      history: z.array(flashcardReviewSchema).max(10_000),
    }).optional(),
  })).max(10_000),
});
const localQuizSchema = z.object({
  id: idField, title: stringField, course: stringField, createdAt: dateField,
  format: z.enum(["multiple-choice", "essay"]).optional(),
  questions: z.array(z.object({
    prompt: stringField,
    options: z.array(stringField).max(20),
    answer: z.number().int().min(0).max(19),
    modelAnswer: stringField.optional(),
    marks: z.number().finite().positive().max(1_000).optional(),
    kind: z.enum(["case-study", "direct"]).optional(),
    topic: z.string().max(160).optional(),
    course: z.string().max(200).optional(),
  })).max(1_000),
});
const localResultSchema = z.object({
  id: idField, term: stringField, code: stringField.optional(), course: stringField,
  credits: z.number().finite().positive().max(1_000), grade: stringField,
  points: z.number().finite().min(0).max(1_000),
  status: z.enum(["completed", "repeated", "resit", "withdrawn", "incomplete"]).optional(),
  verified: z.boolean().optional(),
  source: z.enum(["manual", "transcript", "account"]).optional(),
  forceExcluded: z.boolean().optional(),
  createdAt: dateField,
});
const academicSettingsSchema = z.object({
  schemeId: z.enum(["us-4.0", "ghana-4.0", "scale-5.0", "scale-4.3", "percentage-100", "custom"]),
  scaleMax: z.number().finite().positive().max(1_000),
  repeatPolicy: z.enum(["latest_only", "highest_only", "all_attempts"]),
  targetCgpa: z.number().finite().min(0).max(1_000).nullable(),
  currentSemester: z.string().max(200),
  classificationBasis: z.enum(["cgpa", "fgpa"]).optional(),
  customGrades: z.array(z.object({
    label: z.string().max(100), points: z.number().finite().min(0).max(1_000),
  })).max(100).optional(),
});

const textbookChapterSchema = z.object({
  title: z.string().trim().min(2).max(160),
  objectives: z.array(z.string().max(400)).max(20),
  introduction: z.string().max(6000),
  sections: z.array(z.object({
    heading: z.string().max(200), body: z.string().max(20000),
    workedExample: z.string().max(8000).optional(),
  })).max(20),
  keyTerms: z.array(z.object({ term: z.string().max(160), definition: z.string().max(800) })).max(40),
  summary: z.string().max(6000),
  reviewQuestions: z.array(z.string().max(600)).max(20),
});
const localTextbookSchema = z.object({
  id: idField, title: stringField, course: stringField, createdAt: dateField,
  chapter: textbookChapterSchema,
  sourcePages: z.number().finite().min(0).max(100000).optional(),
});
const councilInfoSchema = z.object({
  confidence: z.enum(["agreed", "mostly-agreed", "split"]).nullable(),
  agreement: z.array(z.string().max(1000)).max(20),
  differences: z.array(z.object({
    topic: z.string().max(500),
    views: z.array(z.object({ member: z.string().max(120), view: z.string().max(2000) })).max(6),
    resolution: z.string().max(2000),
  })).max(12),
  members: z.array(z.object({
    id: z.enum(["gemini", "gpt-oss", "qwen"]),
    label: z.string().max(120),
    answer: z.string().max(30_000),
  })).max(3),
  tiebreakerUsed: z.boolean(),
  substituted: z.boolean().optional(),
  judgedBy: z.string().max(120).optional(),
  notices: z.array(z.string().max(1000)).max(10).optional(),
  incomplete: z.string().max(2000).optional(),
  creditsCharged: z.number().int().min(0).max(10),
});
const chatPhotoAttachmentSchema = z.object({
  thumbnail: z.string().max(80_000),
  markdown: z.string().max(MAX_PHOTO_MARKDOWN_CHARS + 10_000),
  kind: z.enum(DOCUMENT_KINDS),
  confidence: z.number().min(0).max(1),
  tokenEstimate: z.number().int().min(0).max(1_000_000),
  sourceTokenEstimate: z.number().int().min(0).max(1_000_000),
});
const localChatSchema = z.object({
  id: idField, title: z.string().max(200), createdAt: dateField, updatedAt: dateField,
  messages: z.array(z.object({
    role: z.enum(["user", "model"]),
    content: z.string().max(30_000),
    council: councilInfoSchema.optional(),
    attachment: chatPhotoAttachmentSchema.optional(),
  })).max(200),
});
const programmeSchema = z.object({
  id: z.string().refine(isProgrammeId),
  customLabel: z.string().trim().max(120).optional(),
});

const documentMarkdownSchema = z.object({
  markdown: z.string().max(MAX_DOCUMENT_MARKDOWN_CHARS),
  source: z.enum(["digital-pdf", "pptx", "xlsx", "photo", "edited"]),
  kind: z.enum(DOCUMENT_KINDS),
  confidence: z.number().min(0).max(1),
  tokenEstimate: z.number().int().min(0).max(10_000_000),
  sourceTokenEstimate: z.number().int().min(0).max(10_000_000),
  pages: z.number().int().min(0).max(100_000).optional(),
  units: z.number().int().min(0).max(100_000).optional(),
  unitKind: z.enum(["page", "slide", "sheet"]).optional(),
  warnings: z.array(z.string().max(500)).max(8).optional(),
  updatedAt: dateField,
});
const documentMetaSchema = z.object({
  path: z.string().min(1).max(500), course: z.string().max(200),
  displayName: z.string().max(200).optional(),
  markdown: documentMarkdownSchema.optional(),
});
const confidenceLogSchema = z.object({
  confidence: z.enum(["guessing", "fairly-sure", "certain"]),
  correct: z.boolean(), at: dateField,
});
const agentAuditSchema = z.object({
  id: idField, at: dateField, action: z.string().max(80), detail: z.string().max(500),
  costAssistant: z.number().int().min(0).max(40), costDocument: z.number().int().min(0).max(12),
  approval: z.enum(["not-needed", "pending", "approved", "declined"]),
  approvalHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

/**
 * Validation results memoised by item identity. Workspace data is treated
 * as immutable everywhere (updates spread/map into new objects), so an
 * unchanged item object never needs re-validating. Without this, rating
 * one flashcard re-ran zod over every deck, quiz, textbook chapter and
 * chat in the workspace — the main cost of moving to the next card.
 * WeakMap keys let replaced items be garbage-collected.
 */
const validatedItems = new WeakMap<object, Map<z.ZodType<unknown>, unknown>>();

function validItemsCounted<T>(
  value: unknown,
  schema: z.ZodType<T>,
): { items: T[]; dropped: number; invalidSection: boolean } {
  if (value === undefined) return { items: [], dropped: 0, invalidSection: false };
  if (!Array.isArray(value)) return { items: [], dropped: 0, invalidSection: true };
  let dropped = 0;
  const items = value.flatMap((item) => {
    if (item && typeof item === "object") {
      const hit = validatedItems.get(item)?.get(schema as z.ZodType<unknown>);
      if (hit !== undefined) return [hit as T];
    }
    const parsed = schema.safeParse(item);
    if (!parsed.success) { dropped += 1; return []; }
    if (item && typeof item === "object") {
      let bySchema = validatedItems.get(item);
      if (!bySchema) { bySchema = new Map(); validatedItems.set(item, bySchema); }
      bySchema.set(schema as z.ZodType<unknown>, parsed.data);
      // The parsed output is what callers hold and hand back on the next
      // write, so register it as already-validated too.
      if (parsed.data && typeof parsed.data === "object") {
        let outBySchema = validatedItems.get(parsed.data);
        if (!outBySchema) { outBySchema = new Map(); validatedItems.set(parsed.data, outBySchema); }
        outBySchema.set(schema as z.ZodType<unknown>, parsed.data);
      }
    }
    return [parsed.data];
  });
  return { items, dropped, invalidSection: false };
}

export function emptyWorkspace(): WorkspaceData {
  return {
    chats: [], groups: [], tasks: [], courses: [], resources: [], decks: [], quizzes: [], results: [], textbooks: [],
    academicSettings: { ...DEFAULT_ACADEMIC_SETTINGS },
  };
}

export type WorkspaceParseReport = {
  data: WorkspaceData;
  /** Sections present but the wrong shape entirely (e.g. not a list). */
  invalidSections: string[];
  /** Items dropped by validation, per section. */
  droppedItems: Record<string, number>;
  /** True when the value was not a workspace object at all. */
  notAnObject: boolean;
};

/**
 * Validate untrusted browser storage and report what validation had
 * to drop. Stage 4: the report is what lets sync distinguish "the
 * student deleted a deck" from "local storage is corrupt" -- the
 * latter is quarantined and never tombstones the account copy.
 */
export function parseWorkspaceDataWithReport(value: unknown): WorkspaceParseReport {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { data: emptyWorkspace(), invalidSections: [], droppedItems: {}, notAnObject: true };
  }
  const raw = value as Record<string, unknown>;
  const invalidSections: string[] = [];
  const droppedItems: Record<string, number> = {};
  const counted = <T,>(section: string, result: { items: T[]; dropped: number; invalidSection: boolean }): T[] => {
    if (result.invalidSection) invalidSections.push(section);
    if (result.dropped > 0) droppedItems[section] = result.dropped;
    return result.items;
  };
  const settings = academicSettingsSchema.safeParse(raw.academicSettings);
  if (raw.academicSettings !== undefined && !settings.success) invalidSections.push("academicSettings");
  const programme = programmeSchema.safeParse(raw.programme);
  if (raw.programme !== undefined && raw.programme !== null && !programme.success) {
    invalidSections.push("programme");
  }
  // Stage E: EVERY value section reports present-but-invalid, not
  // just settings/programme. agentMemory/guideState parse failures
  // used to collapse silently to undefined and the toggles to their
  // defaults; sync then stamped the collapse fresh and it won LWW
  // over the account copy, wiping memory/settings everywhere.
  // Explicit null is the deliberate-clear marker (sync schema v7)
  // and is valid for programme/agentMemory/guideState.
  const agentMemory = parseAgentMemory(raw.agentMemory);
  if (raw.agentMemory !== undefined && raw.agentMemory !== null && !agentMemory) {
    invalidSections.push("agentMemory");
  }
  const guideState = parseGuideState(raw.guideState);
  if (raw.guideState !== undefined && raw.guideState !== null && !guideState) {
    invalidSections.push("guideState");
  }
  if (
    raw.assistantHistoryCollapsed !== undefined &&
    typeof raw.assistantHistoryCollapsed !== "boolean"
  ) {
    invalidSections.push("assistantHistoryCollapsed");
  }
  if (
    raw.assistantStudyMode !== undefined &&
    raw.assistantStudyMode !== "normal" &&
    raw.assistantStudyMode !== "try-first" &&
    raw.assistantStudyMode !== "explain-back"
  ) {
    invalidSections.push("assistantStudyMode");
  }
  const data: WorkspaceData = {
    chats: counted("chats", validItemsCounted(raw.chats, localChatSchema)),
    groups: counted("groups", validItemsCounted(raw.groups, localGroupSchema)),
    tasks: counted("tasks", validItemsCounted(raw.tasks, localTaskSchema)),
    courses: counted("courses", validItemsCounted(raw.courses, localCourseSchema)),
    resources: counted("resources", validItemsCounted(raw.resources, localResourceSchema)),
    decks: counted("decks", validItemsCounted(raw.decks, localDeckSchema)),
    quizzes: counted("quizzes", validItemsCounted(raw.quizzes, localQuizSchema)),
    results: counted("results", validItemsCounted(raw.results, localResultSchema)),
    textbooks: counted("textbooks", validItemsCounted(raw.textbooks, localTextbookSchema)),
    academicSettings: settings.success ? settings.data : { ...DEFAULT_ACADEMIC_SETTINGS },
    programme: programme.success
      ? { id: programme.data.id as ProgrammeSelection["id"], customLabel: programme.data.customLabel }
      : undefined,
    documentMeta: counted("documentMeta", validItemsCounted(raw.documentMeta, documentMetaSchema)).slice(-MAX_DOCUMENT_META_ITEMS),
    assistantHistoryCollapsed: parseHistoryCollapsed(raw.assistantHistoryCollapsed),
    assistantStudyMode: parseAssistantStudyMode(raw.assistantStudyMode),
    confidenceLog: counted("confidenceLog", validItemsCounted(raw.confidenceLog, confidenceLogSchema)).slice(-MAX_CONFIDENCE_LOG_ITEMS),
    agentMemory,
    // Stage 3 minimisation on read: pre-minimisation entries held
    // proposal labels (topic/correction/course text). Only
    // kind/count/enum details survive, so old content clears from
    // display, storage and sync on the next write.
    agentAudit: counted("agentAudit", validItemsCounted(raw.agentAudit, agentAuditSchema))
      .slice(-MAX_AGENT_AUDIT_ITEMS)
      .map((entry) => ({ ...entry, detail: minimiseAuditDetail(entry.action, entry.detail) })),
    guideState,
  };
  return { data, invalidSections, droppedItems, notAnObject: false };
}

/** Validate untrusted browser storage instead of trusting its shape. */
export function parseWorkspaceData(value: unknown): WorkspaceData {
  return parseWorkspaceDataWithReport(value).data;
}

function storageKeyFor(userId: string) {
  return `${KEY_PREFIX}.${encodeURIComponent(userId)}`;
}


export function workspaceStorageKeyFor(userId: string): string {
  return storageKeyFor(userId);
}

/**
 * Recovery copies (Stage 4). Two per-account slots, both local-only:
 * - quarantine: the exact raw bytes that failed validation, kept so
 *   the student can export them and so sync can prove corruption
 *   instead of treating the collapse as deletions;
 * - backup: the last good raw copy before a write that suddenly
 *   shrank the workspace by half or more.
 * Meta records why/when and whether corruption is still active
 * (blocking pushes of the affected sections). Copies are cleared on
 * explicit workspace deletion and account deletion, never synced.
 */
export type WorkspaceRecoveryMeta = {
  kind: "quarantine" | "backup";
  at: string;
  reason: string;
  sections: string[];
  bytes: number;
  truncated: boolean;
  active: boolean;
  rawHash: string;
};

function recoveryKeyFor(prefix: string, userId: string) {
  return `${prefix}.${encodeURIComponent(userId)}`;
}

function rawHashOf(raw: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < raw.length; i += 1) {
    hash = Math.imul(hash ^ raw.charCodeAt(i), 0x01000193) >>> 0;
  }
  return `${raw.length}:${hash.toString(16)}`;
}

function readRecoveryMeta(prefix: string, userId: string): WorkspaceRecoveryMeta | null {
  try {
    const raw = window.localStorage.getItem(`${recoveryKeyFor(prefix, userId)}.meta`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WorkspaceRecoveryMeta>;
    if (typeof parsed.at !== "string" || typeof parsed.reason !== "string") return null;
    return {
      kind: prefix === QUARANTINE_PREFIX ? "quarantine" : "backup",
      at: parsed.at,
      reason: parsed.reason,
      sections: Array.isArray(parsed.sections)
        ? parsed.sections.filter((entry): entry is string => typeof entry === "string")
        : [],
      bytes: typeof parsed.bytes === "number" ? parsed.bytes : 0,
      truncated: parsed.truncated === true,
      active: parsed.active === true,
      rawHash: typeof parsed.rawHash === "string" ? parsed.rawHash : "",
    };
  } catch {
    return null;
  }
}

function storeRecoveryCopy(
  prefix: string,
  userId: string,
  raw: string,
  reason: string,
  sections: string[],
  active: boolean,
): void {
  const rawHash = rawHashOf(raw);
  const existing = readRecoveryMeta(prefix, userId);
  if (existing && existing.rawHash === rawHash && existing.active === active) return;
  let stored = raw;
  let truncated = false;
  try {
    window.localStorage.setItem(recoveryKeyFor(prefix, userId), stored);
  } catch {
    // Storage quota: keep a bounded prefix rather than nothing, and
    // say so in the meta/export instead of pretending it is whole.
    stored = raw.slice(0, 262_144);
    truncated = true;
    try {
      window.localStorage.setItem(recoveryKeyFor(prefix, userId), stored);
    } catch {
      return;
    }
  }
  const meta: WorkspaceRecoveryMeta = {
    kind: prefix === QUARANTINE_PREFIX ? "quarantine" : "backup",
    at: new Date().toISOString(),
    reason,
    sections,
    bytes: raw.length,
    truncated,
    active,
    rawHash,
  };
  try {
    window.localStorage.setItem(
      `${recoveryKeyFor(prefix, userId)}.meta`,
      JSON.stringify(meta),
    );
  } catch {
    // Meta is advisory; the copy itself is already stored.
  }
}

function setRecoveryActive(prefix: string, userId: string, active: boolean): void {
  const meta = readRecoveryMeta(prefix, userId);
  if (!meta || meta.active === active) return;
  try {
    window.localStorage.setItem(
      `${recoveryKeyFor(prefix, userId)}.meta`,
      JSON.stringify({ ...meta, active }),
    );
  } catch { /* advisory */ }
}

/** Active corruption for an account, if any (blocks affected pushes). */
export function workspaceCorruption(
  userId: string | null = typeof window === "undefined" ? null : activeWorkspaceUserId(),
): WorkspaceRecoveryMeta | null {
  if (typeof window === "undefined" || !userId) return null;
  const meta = readRecoveryMeta(QUARANTINE_PREFIX, userId);
  return meta?.active ? meta : null;
}

/** Any recovery copy (quarantine first, then backup) for Settings. */
export function workspaceRecovery(
  userId: string | null = typeof window === "undefined" ? null : activeWorkspaceUserId(),
): WorkspaceRecoveryMeta | null {
  if (typeof window === "undefined" || !userId) return null;
  return (
    readRecoveryMeta(QUARANTINE_PREFIX, userId) ??
    readRecoveryMeta(BACKUP_PREFIX, userId)
  );
}

/**
 * Exportable recovery file: an envelope around the exact stored
 * bytes (which may not be valid JSON -- that is the point), labelled
 * with reason/truncation so it is never mistaken for a clean export.
 */
export function exportWorkspaceRecovery(
  userId: string | null = typeof window === "undefined" ? null : activeWorkspaceUserId(),
): { filename: string; content: string } | null {
  if (typeof window === "undefined" || !userId) return null;
  for (const prefix of [QUARANTINE_PREFIX, BACKUP_PREFIX]) {
    const meta = readRecoveryMeta(prefix, userId);
    if (!meta) continue;
    const raw = window.localStorage.getItem(recoveryKeyFor(prefix, userId)) ?? "";
    return {
      filename: `colosseum-workspace-recovery-${meta.kind}.json`,
      content: JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          kind: meta.kind,
          quarantinedAt: meta.at,
          reason: meta.reason,
          sections: meta.sections,
          originalBytes: meta.bytes,
          truncated: meta.truncated,
          rawWorkspace: raw,
        },
        null,
        2,
      ),
    };
  }
  return null;
}

/** Discard recovery copies (student decision in Settings). */
export function discardWorkspaceRecovery(
  userId: string | null = typeof window === "undefined" ? null : activeWorkspaceUserId(),
): void {
  if (typeof window === "undefined" || !userId) return;
  for (const prefix of [QUARANTINE_PREFIX, BACKUP_PREFIX]) {
    window.localStorage.removeItem(recoveryKeyFor(prefix, userId));
    window.localStorage.removeItem(`${recoveryKeyFor(prefix, userId)}.meta`);
  }
}

/**
 * Explicit delete-workspace-everywhere intent. The mass-deletion
 * guard would otherwise (correctly) refuse the sudden collapse;
 * this short-lived per-account marker is how the confirmed Settings
 * action -- and only it -- authorises tombstoning everything.
 */
export function markIntentionalWorkspaceClear(userId: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      recoveryKeyFor(INTENTIONAL_CLEAR_PREFIX, userId),
      String(Date.now()),
    );
  } catch { /* guard will hold; Settings confirm path still works */ }
}

export function consumeIntentionalWorkspaceClear(userId: string): boolean {
  if (typeof window === "undefined") return false;
  const key = recoveryKeyFor(INTENTIONAL_CLEAR_PREFIX, userId);
  const raw = window.localStorage.getItem(key);
  if (!raw) return false;
  window.localStorage.removeItem(key);
  const at = Number(raw);
  return Number.isFinite(at) && Date.now() - at < 10 * 60_000;
}

function workspaceItemCount(data: WorkspaceData): number {
  return [
    data.chats, data.groups, data.tasks, data.courses, data.resources,
    data.decks, data.quizzes, data.results, data.textbooks ?? [],
    data.documentMeta ?? [], data.confidenceLog ?? [], data.agentAudit ?? [],
  ].reduce((total, list) => total + list.length, 0);
}

/**
 * Before a write replaces a good copy with a suddenly-collapsed one
 * (app bug, bad merge), keep the good bytes as the backup slot.
 * Intentional clears remove the key directly and never reach here.
 */
function backupBeforeMassShrink(userId: string, next: WorkspaceData): void {
  try {
    const existingRaw = window.localStorage.getItem(storageKeyFor(userId));
    if (!existingRaw || existingRaw === "{}") return;
    // Hot path (flashcard rating writes constantly): reuse the parse
    // cache count instead of re-parsing megabytes on every write.
    let before: number;
    if (workspaceCache && workspaceCache.userId === userId && workspaceCache.raw === existingRaw) {
      before = workspaceItemCount(workspaceCache.data);
    } else {
      const report = parseWorkspaceDataWithReport(JSON.parse(existingRaw));
      if (report.notAnObject || report.invalidSections.length > 0) return;
      before = workspaceItemCount(report.data);
    }
    const after = workspaceItemCount(next);
    if (before >= 10 && after <= before / 2) {
      storeRecoveryCopy(
        BACKUP_PREFIX, userId, existingRaw,
        "Workspace suddenly shrank by half or more on this device",
        [], false,
      );
    }
  } catch {
    // Existing copy unreadable: readWorkspace quarantine owns that.
  }
}

export function activeWorkspaceUserId(): string | null {
  if (typeof window === "undefined") return null;
  const userId = window.localStorage.getItem(OWNER_KEY);
  return userId && /^[A-Za-z0-9_-]{1,128}$/.test(userId) ? userId : null;
}

/**
 * Bind the local workspace copy to the signed-in account. Signing out removes the
 * active-owner pointer, so the next account on this browser gets its own
 * workspace instead of inheriting the previous student's local records.
 * Legacy unscoped data is deliberately not auto-migrated: there is no safe
 * way to prove which account it belonged to.
 */
export function setActiveWorkspaceUser(userId: string | null) {
  if (typeof window === "undefined") return;
  const current = activeWorkspaceUserId();
  if (current !== userId) workspaceCache = null;
  if (userId && /^[A-Za-z0-9_-]{1,128}$/.test(userId)) {
    window.localStorage.setItem(OWNER_KEY, userId);
  } else {
    window.localStorage.removeItem(OWNER_KEY);
  }
  if (current !== userId) window.dispatchEvent(new CustomEvent(WORKSPACE_EVENT));
}

/**
 * Last parsed workspace, keyed by owner + the exact stored string.
 * readWorkspace() is called on every workspace event and inside most
 * update helpers; with a multi-megabyte workspace each call used to
 * JSON.parse and zod-validate everything again (rating one flashcard
 * paid that three times). The stored string is the cache key, so an
 * external change (another tab, clear, account switch) still re-parses.
 * Callers must treat the returned data as immutable — updates already
 * spread/map into new objects throughout the app.
 */
let workspaceCache: { userId: string; raw: string; data: WorkspaceData } | null = null;

export function readWorkspace(): WorkspaceData {
  if (typeof window === "undefined") return emptyWorkspace();
  const userId = activeWorkspaceUserId();
  if (!userId) return emptyWorkspace();
  const raw = window.localStorage.getItem(storageKeyFor(userId)) || "{}";
  if (workspaceCache && workspaceCache.userId === userId && workspaceCache.raw === raw) {
    return workspaceCache.data;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Corrupt bytes: quarantine them exactly, report active
    // corruption so sync holds pushes instead of tombstoning the
    // account copy from this collapsed empty workspace.
    if (raw !== "{}") {
      storeRecoveryCopy(
        QUARANTINE_PREFIX, userId, raw,
        "Local workspace data could not be read (invalid JSON)",
        [], true,
      );
    }
    return emptyWorkspace();
  }
  const report = parseWorkspaceDataWithReport(parsed);
  const droppedSections = Object.keys(report.droppedItems);
  if (report.notAnObject || report.invalidSections.length > 0 || droppedSections.length > 0) {
    storeRecoveryCopy(
      QUARANTINE_PREFIX, userId, raw,
      report.notAnObject
        ? "Local workspace data was not a workspace object"
        : "Some local workspace sections failed validation",
      [...new Set([...report.invalidSections, ...droppedSections])],
      true,
    );
  } else if (workspaceCorruption(userId)) {
    // A clean copy replaced the corrupt one (restore merge or a
    // fresh write): corruption is no longer active. The quarantined
    // bytes stay available for export until discarded in Settings.
    setRecoveryActive(QUARANTINE_PREFIX, userId, false);
  }
  workspaceCache = { userId, raw, data: report.data };
  return report.data;
}

/** Returns false when browser storage is full — callers must tell the student. */
export function writeWorkspace(data: WorkspaceData): boolean {
  if (typeof window === "undefined") return false;
  const userId = activeWorkspaceUserId();
  if (!userId) return false;
  const parsed = parseWorkspaceData(data);
  backupBeforeMassShrink(userId, parsed);
  const raw = JSON.stringify(parsed);
  try {
    window.localStorage.setItem(storageKeyFor(userId), raw);
  } catch {
    return false;
  }
  // A clean write replacing corrupt bytes deactivates corruption
  // (quarantined copy retained); the provider's persisted quarantine
  // and the mass-deletion guard still hold any collapsed sections.
  if (workspaceCorruption(userId)) setRecoveryActive(QUARANTINE_PREFIX, userId, false);
  // Prime the cache before dispatching, so listeners re-reading the
  // workspace get this exact object instead of re-parsing storage.
  workspaceCache = { userId, raw, data: parsed };
  window.dispatchEvent(new CustomEvent(WORKSPACE_EVENT));
  return true;
}

/** Persist and report the parsed result; dropped=true when schema parsing
 * removed/shortened items so callers never claim a silent loss was saved. */
export function persistWorkspace(data: WorkspaceData): { ok: boolean; data: WorkspaceData; dropped: boolean } {
  const parsed = parseWorkspaceData(data);
  const count = (d: WorkspaceData) => [d.chats,d.groups,d.tasks,d.courses,d.resources,d.decks,d.quizzes,d.results,d.textbooks ?? [],d.documentMeta ?? []].reduce((n,a)=>n+a.length,0);
  const raw = JSON.stringify(parsed);
  // Same dropped rule as before, but only stringify the (potentially
  // multi-megabyte) input in the rare branch that needs its length.
  const dropped = count(parsed) < count(data)
    || (count(parsed) > count(data) && raw.length < JSON.stringify(data).length - 2);
  const userId = typeof window === "undefined" ? null : activeWorkspaceUserId();
  if (!userId) return { ok: false, data: parsed, dropped };
  backupBeforeMassShrink(userId, parsed);
  try {
    window.localStorage.setItem(storageKeyFor(userId), raw);
  } catch { return { ok: false, data: parsed, dropped }; }
  if (workspaceCorruption(userId)) setRecoveryActive(QUARANTINE_PREFIX, userId, false);
  workspaceCache = { userId, raw, data: parsed };
  window.dispatchEvent(new CustomEvent(WORKSPACE_EVENT));
  return { ok: true, data: parsed, dropped };
}

/** Clear the current account's browser workspace and any legacy unscoped data. */
export function clearWorkspace() {
  if (typeof window === "undefined") return;
  workspaceCache = null;
  const userId = activeWorkspaceUserId();
  if (userId) {
    // Confirmed delete-everywhere: authorise the mass tombstone the
    // guard would otherwise refuse, and drop recovery copies so
    // deleted data does not linger on this device.
    markIntentionalWorkspaceClear(userId);
    discardWorkspaceRecovery(userId);
    window.localStorage.removeItem(storageKeyFor(userId));
  }
  window.localStorage.removeItem(LEGACY_KEY);
  window.dispatchEvent(new CustomEvent(WORKSPACE_EVENT));
}

/**
 * Remove one account's local workspace copy and recovery copies
 * from this device WITHOUT marking an intentional clear (Stage E
 * shared-device retention). Sign-out and account deletion use this:
 * the account copy on the server is untouched, and the next sign-in
 * re-pulls it. Deliberately unlike clearWorkspace(), which is the
 * delete-everywhere action and authorises mass tombstoning -- using
 * it on sign-out would delete the account workspace on next login.
 */
export function removeLocalWorkspaceCopy(userId: string): void {
  if (typeof window === "undefined" || !userId) return;
  discardWorkspaceRecovery(userId);
  window.localStorage.removeItem(storageKeyFor(userId));
  window.localStorage.removeItem(recoveryKeyFor(INTENTIONAL_CLEAR_PREFIX, userId));
  if (activeWorkspaceUserId() === userId) {
    workspaceCache = null;
    window.localStorage.removeItem(OWNER_KEY);
    window.dispatchEvent(new CustomEvent(WORKSPACE_EVENT));
  }
}

export function newId() {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

export function localInviteCode() {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[byte % 32]).join("");
}
