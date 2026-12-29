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
import type { AgentAuditEntry } from "./agent";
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
};

const OWNER_KEY = "colosseum.local-workspace.owner.v1";
const LEGACY_KEY = "colosseum.local-workspace.v1";
const KEY_PREFIX = "colosseum.local-workspace.v2";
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

function validItems<T>(value: unknown, schema: z.ZodType<T>): T[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (item && typeof item === "object") {
      const hit = validatedItems.get(item)?.get(schema as z.ZodType<unknown>);
      if (hit !== undefined) return [hit as T];
    }
    const parsed = schema.safeParse(item);
    if (!parsed.success) return [];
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
}

export function emptyWorkspace(): WorkspaceData {
  return {
    chats: [], groups: [], tasks: [], courses: [], resources: [], decks: [], quizzes: [], results: [], textbooks: [],
    academicSettings: { ...DEFAULT_ACADEMIC_SETTINGS },
  };
}

/** Validate untrusted browser storage instead of trusting its shape. */
export function parseWorkspaceData(value: unknown): WorkspaceData {
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptyWorkspace();
  const raw = value as Record<string, unknown>;
  const settings = academicSettingsSchema.safeParse(raw.academicSettings);
  const programme = programmeSchema.safeParse(raw.programme);
  return {
    chats: validItems(raw.chats, localChatSchema),
    groups: validItems(raw.groups, localGroupSchema),
    tasks: validItems(raw.tasks, localTaskSchema),
    courses: validItems(raw.courses, localCourseSchema),
    resources: validItems(raw.resources, localResourceSchema),
    decks: validItems(raw.decks, localDeckSchema),
    quizzes: validItems(raw.quizzes, localQuizSchema),
    results: validItems(raw.results, localResultSchema),
    textbooks: validItems(raw.textbooks, localTextbookSchema),
    academicSettings: settings.success ? settings.data : { ...DEFAULT_ACADEMIC_SETTINGS },
    programme: programme.success
      ? { id: programme.data.id as ProgrammeSelection["id"], customLabel: programme.data.customLabel }
      : undefined,
    documentMeta: validItems(raw.documentMeta, documentMetaSchema).slice(-500),
    assistantHistoryCollapsed: parseHistoryCollapsed(raw.assistantHistoryCollapsed),
    assistantStudyMode: parseAssistantStudyMode(raw.assistantStudyMode),
    confidenceLog: validItems(raw.confidenceLog, confidenceLogSchema).slice(-500),
    agentMemory: parseAgentMemory(raw.agentMemory),
    agentAudit: validItems(raw.agentAudit, agentAuditSchema).slice(-200),
  };
}

function storageKeyFor(userId: string) {
  return `${KEY_PREFIX}.${encodeURIComponent(userId)}`;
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
  try {
    const raw = window.localStorage.getItem(storageKeyFor(userId)) || "{}";
    if (workspaceCache && workspaceCache.userId === userId && workspaceCache.raw === raw) {
      return workspaceCache.data;
    }
    const data = parseWorkspaceData(JSON.parse(raw));
    workspaceCache = { userId, raw, data };
    return data;
  } catch {
    return emptyWorkspace();
  }
}

/** Returns false when browser storage is full — callers must tell the student. */
export function writeWorkspace(data: WorkspaceData): boolean {
  if (typeof window === "undefined") return false;
  const userId = activeWorkspaceUserId();
  if (!userId) return false;
  const parsed = parseWorkspaceData(data);
  const raw = JSON.stringify(parsed);
  try {
    window.localStorage.setItem(storageKeyFor(userId), raw);
  } catch {
    return false;
  }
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
  try {
    window.localStorage.setItem(storageKeyFor(userId), raw);
  } catch { return { ok: false, data: parsed, dropped }; }
  workspaceCache = { userId, raw, data: parsed };
  window.dispatchEvent(new CustomEvent(WORKSPACE_EVENT));
  return { ok: true, data: parsed, dropped };
}

/** Clear the current account's browser workspace and any legacy unscoped data. */
export function clearWorkspace() {
  if (typeof window === "undefined") return;
  workspaceCache = null;
  const userId = activeWorkspaceUserId();
  if (userId) window.localStorage.removeItem(storageKeyFor(userId));
  window.localStorage.removeItem(LEGACY_KEY);
  window.dispatchEvent(new CustomEvent(WORKSPACE_EVENT));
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
