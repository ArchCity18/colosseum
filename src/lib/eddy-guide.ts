/**
 * Eddy guide: the welcome tour that answers the navigation
 * complaints. Pure logic only — steps, persisted state, and the
 * decision of what (if anything) to show. The component renders;
 * this file decides, so the rules are unit-testable without a DOM.
 *
 * State lives in the synced `guideState` workspace section
 * (migration 0028), so finishing or dismissing the tour on one
 * device is remembered on every device. Before 0028 is applied the
 * section stays on-device and sync reports honestly, exactly like
 * agentMemory did before 0025; nothing else is affected.
 */

export const GUIDE_VERSION = 1;

export type GuideStatus = "completed" | "dismissed" | "offered";

export type GuideState = {
  status: GuideStatus;
  /** Tour version the student last saw; a future tour can re-offer. */
  version: number;
  updatedAt: string;
};

export type GuideStep = {
  id: string;
  title: string;
  body: string;
  /** data-guide attribute of the real nav target to spotlight. */
  target?: string;
  /** Where the step's feature lives, for the "take me there" link. */
  href?: string;
  hrefLabel?: string;
};

export const GUIDE_STEPS: readonly GuideStep[] = [
  {
    id: "welcome",
    title: "Hello, this is Eddy. Welcome to Colosseum.",
    body: "I am your study agent. Give me about a minute and I will show you where everything lives, so you never have to hunt for a page again. You can skip at any point — nothing here is compulsory.",
  },
  {
    id: "overview",
    title: "Overview is home base",
    body: "Your dashboard shows what is due, your decks and quizzes, and quick ways into every tool. Whenever you feel lost, come back here first.",
    target: "nav-overview",
    href: "/",
    hrefLabel: "Open Overview",
  },
  {
    id: "upload",
    title: "Bring your materials",
    body: "Upload a PDF, PowerPoint, Excel file or a photo of your notes. Colosseum turns it into flashcards, a quiz or a textbook chapter. You will find the upload buttons on the Flashcards, Quizzes and Textbook pages.",
    target: "nav-textbook",
    href: "/textbook",
    hrefLabel: "Open Textbook",
  },
  {
    id: "study-tools",
    title: "Flashcards and quizzes that remember you",
    body: "Flashcards come back right before you would forget them, and quizzes show where your confidence does not match your answers. Both work offline once they are saved.",
    target: "nav-flashcards",
    href: "/flashcards",
    hrefLabel: "Open Flashcards",
  },
  {
    id: "assistant",
    title: "Ask the assistant — or the Council",
    body: "The AI study assistant answers questions from your materials. Turn on AI Council and two models answer while Qwen judges which answer is stronger. A normal question costs 1 assistant credit; Council costs 3.",
    target: "nav-assistant",
    href: "/assistant",
    hrefLabel: "Open the assistant",
  },
  {
    id: "courses",
    title: "Courses keep everything filed",
    body: "Each course gathers its documents, chapters, decks and quizzes in one shelf, and you can read your PDFs inside Colosseum. If a document ever feels lost, it is probably here.",
    target: "nav-courses",
    href: "/courses",
    hrefLabel: "Open Courses",
  },
  {
    id: "offline-sync",
    title: "Offline works, and devices stay in step",
    body: "Your decks, quizzes, chapters and planner keep working without a connection, and changes sync to your other devices when you are back online. This pill tells you honestly whether you are synced.",
    target: "sync-pill",
  },
  {
    id: "credits",
    title: "Credits, stated plainly",
    body: "AI features run on hourly fair-use credits: 40 assistant, 12 document and 8 transcript credits an hour. Every page shows what is left before you spend, and a failed generation does not quietly keep your credit.",
    target: "nav-assistant",
    href: "/help",
    hrefLabel: "Read how credits work",
  },
  {
    id: "ask-eddy",
    title: "And I am always up here",
    body: "Tap Ask Eddy on any page and I will inspect your materials, propose a revision plan, and act only after you approve the exact action and cost. Want this tour again later? It lives in Help and Settings as “Show me around”.",
    target: "ask-eddy",
  },
] as const;

export function parseGuideState(value: unknown): GuideState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.status !== "completed" && raw.status !== "dismissed" && raw.status !== "offered") {
    return undefined;
  }
  if (typeof raw.version !== "number" || !Number.isInteger(raw.version) || raw.version < 1) {
    return undefined;
  }
  if (typeof raw.updatedAt !== "string" || raw.updatedAt.length > 60) return undefined;
  return { status: raw.status, version: raw.version, updatedAt: raw.updatedAt };
}

export function guideStateFor(status: GuideStatus, now = new Date()): GuideState {
  return { status, version: GUIDE_VERSION, updatedAt: now.toISOString() };
}

/**
 * What to show on a signed-in page load:
 * - "tour": a brand-new workspace (no study content yet) that has
 *   never seen the guide — Eddy introduces himself.
 * - "offer": an existing student with content who has never been
 *   offered the tour — one gentle, dismissible invitation, never a
 *   forced overlay.
 * - "none": already completed, dismissed, or offered for this
 *   version. Replay is always available on request.
 */
export function decideGuidePresentation(
  state: GuideState | undefined,
  hasStudyContent: boolean,
): "tour" | "offer" | "none" {
  if (state && state.version >= GUIDE_VERSION) return "none";
  return hasStudyContent ? "offer" : "tour";
}

/** Content that marks an account as already established. */
export function workspaceHasStudyContent(data: {
  chats?: unknown[];
  decks?: unknown[];
  quizzes?: unknown[];
  textbooks?: unknown[];
  courses?: unknown[];
  tasks?: unknown[];
  results?: unknown[];
  documentMeta?: unknown[];
}): boolean {
  return [
    data.chats,
    data.decks,
    data.quizzes,
    data.textbooks,
    data.courses,
    data.tasks,
    data.results,
    data.documentMeta,
  ].some((list) => Array.isArray(list) && list.length > 0);
}
