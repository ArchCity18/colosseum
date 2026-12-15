import {
  AcademicSettings,
  CourseStatus,
  DEFAULT_ACADEMIC_SETTINGS,
} from "./academic";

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
export type FlashcardRating = "again" | "hard" | "good";
export type LocalFlashcardReview = {
  rating: FlashcardRating;
  reviewedAt: string;
  nextReviewAt: string;
  intervalDays: number;
};
export type LocalDeck = {
  id: string;
  title: string;
  course: string;
  cards: {
    id: string;
    front: string;
    back: string;
    review?: { intervalDays: number; nextReviewAt: string; history: LocalFlashcardReview[] };
  }[];
  createdAt: string;
};
export type LocalQuiz = {
  id: string;
  title: string;
  course: string;
  questions: { prompt: string; options: string[]; answer: number }[];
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
export type WorkspaceData = {
  groups: LocalGroup[];
  tasks: LocalTask[];
  courses: LocalCourse[];
  resources: LocalResource[];
  decks: LocalDeck[];
  quizzes: LocalQuiz[];
  results: LocalResult[];
  academicSettings?: AcademicSettings;
};

const KEY = "colosseum.local-workspace.v1";
const empty: WorkspaceData = {
  groups: [],
  tasks: [],
  courses: [],
  resources: [],
  decks: [],
  quizzes: [],
  results: [],
  academicSettings: DEFAULT_ACADEMIC_SETTINGS,
};

export function readWorkspace(): WorkspaceData {
  if (typeof window === "undefined") return empty;
  try {
    const parsed = JSON.parse(window.localStorage.getItem(KEY) || "{}");
    return {
      ...empty,
      ...parsed,
      academicSettings: {
        ...DEFAULT_ACADEMIC_SETTINGS,
        ...(parsed.academicSettings || {}),
      },
    };
  } catch {
    return empty;
  }
}

export function writeWorkspace(data: WorkspaceData) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(KEY, JSON.stringify(data));
  window.dispatchEvent(new CustomEvent("colosseum:workspace"));
}

export function newId() {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

export function localInviteCode() {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}
