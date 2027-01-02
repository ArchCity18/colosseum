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

export const GUIDE_VERSION = 4;

export type GuideStatus = "completed" | "dismissed" | "offered";

export type GuideSectionState = {
  status: GuideStatus;
  version: number;
  updatedAt: string;
};

export type GuideState = {
  status: GuideStatus;
  /** Tour version the student last saw; a future tour can re-offer. */
  version: number;
  updatedAt: string;
  /** Per-section mini-guide state, keyed by section id. */
  sections?: Record<string, GuideSectionState>;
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
  /** In-card visual scene id; defaults to the step id. */
  visual?: string;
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
    body: "Upload a PDF, PowerPoint or Excel file and Colosseum turns it into flashcards, a quiz or a textbook chapter. Photos go in the assistant, where Eddy can read notes and diagrams. You will find document upload on the Flashcards, Quizzes and Textbook pages.",
    target: "nav-textbook",
    href: "/textbook",
    hrefLabel: "Open Textbook",
  },
  {
    id: "flashcards",
    title: "Flashcards that remember you",
    body: "See the question, recall the answer, flip the card, then rate yourself honestly. Cards you find hard return sooner; cards you know return right before you would forget them. They work offline once saved.",
    target: "nav-flashcards",
    href: "/flashcards",
    hrefLabel: "Open Flashcards",
  },
  {
    id: "quizzes",
    title: "Quizzes that expose weak spots",
    body: "Sit a multiple-choice or essay paper made from your materials. Colosseum marks it and shows where your confidence did not match your answers, so revision goes where it matters.",
    target: "nav-quizzes",
    href: "/quizzes",
    hrefLabel: "Open Quizzes",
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
    body: "AI features run on hourly fair-use credits: 40 assistant, 12 document and 8 transcript credits an hour. The assistant and document generator show what is left, Eddy shows the exact cost before you approve, and a failed generation does not quietly keep your credit.",
    target: "nav-assistant",
    href: "/help",
    hrefLabel: "Read how credits work",
  },
  {
    id: "more-places",
    title: "The rest of the map",
    body: "Groups is for classmates and shared material. Academic tracks courses, credits, CGPA and FGPA. Planner holds study tasks, Resources keeps useful links, and Settings holds your programme, sync health, data export and this tour. On a phone, the menu and bottom tabs reach them all.",
    visual: "groups",
    href: "/groups",
    hrefLabel: "Open Groups",
  },
  {
    id: "ask-eddy",
    title: "And I am always up here",
    body: "Tap Ask Eddy on any page and I will inspect your materials, propose a revision plan, and act only after you approve the exact action and cost. Inside Ask Eddy, the self-learning toggle sits at the top — off by default, and typing “turn self-learning on” there is free. Want this tour again later? It lives in Help and Settings as “Show me around”.",
    target: "ask-eddy",
  },
] as const;

export function parseGuideState(value: unknown): GuideState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.status !== "completed" && raw.status !== "dismissed" && raw.status !== "offered") {
    return undefined;
  }
  if (typeof raw.version !== "number" || !Number.isInteger(raw.version) || raw.version < 0) {
    return undefined;
  }
  if (typeof raw.updatedAt !== "string" || raw.updatedAt.length > 60) return undefined;
  const sections: Record<string, GuideSectionState> = {};
  if (raw.sections && typeof raw.sections === "object" && !Array.isArray(raw.sections)) {
    for (const [key, value] of Object.entries(raw.sections as Record<string, unknown>).slice(0, 24)) {
      if (!/^[a-z-]{1,32}$/.test(key) || !value || typeof value !== "object") continue;
      const entry = value as Record<string, unknown>;
      if (entry.status !== "completed" && entry.status !== "dismissed" && entry.status !== "offered") continue;
      if (typeof entry.version !== "number" || !Number.isInteger(entry.version) || entry.version < 1) continue;
      if (typeof entry.updatedAt !== "string" || entry.updatedAt.length > 60) continue;
      sections[key] = { status: entry.status, version: entry.version, updatedAt: entry.updatedAt };
    }
  }
  return {
    status: raw.status,
    version: raw.version,
    updatedAt: raw.updatedAt,
    ...(Object.keys(sections).length ? { sections } : {}),
  };
}

export function guideStateFor(
  status: GuideStatus,
  now = new Date(),
  previous?: GuideState,
): GuideState {
  return {
    status,
    version: GUIDE_VERSION,
    updatedAt: now.toISOString(),
    ...(previous?.sections ? { sections: previous.sections } : {}),
  };
}

export const SECTION_GUIDE_VERSION = 1;

export type SectionGuide = {
  id: string;
  label: string;
  steps: readonly GuideStep[];
};

const step = (
  id: string,
  title: string,
  body: string,
  visual: string,
  target?: string,
): GuideStep => ({ id, title, body, visual, target });

/**
 * Contextual mini-guides: first time a student opens a section,
 * Eddy offers a 4-step tour of that section only — what to press,
 * in what order — with a visual of the feature on every step.
 * Existing students get the same gentle once-per-section offer.
 */
export const SECTION_GUIDES: Record<string, SectionGuide> = {
  "/flashcards": {
    id: "flashcards",
    label: "Flashcards",
    steps: [
      step("fc-open", "Open a deck to start", "Press a deck here. The number due tells you how many cards are waiting for review today.", "flashcards", "flashcards-body"),
      step("fc-recall", "Read, recall, then flip", "Read the question and say the answer in your head first. Then press the card to flip it and check yourself.", "flashcards"),
      step("fc-rate", "Rate yourself honestly", "After flipping, press Again, Hard, Good or Easy. Honest ratings are how Colosseum times your next review.", "flashcards"),
      step("fc-make", "Make cards from your material", "Press Make a set from a document up here to turn a PDF, slides or spreadsheet into a deck, or Create a deck to write cards by hand.", "upload", "flashcards-actions"),
    ],
  },
  "/quizzes": {
    id: "quizzes",
    label: "Quizzes",
    steps: [
      step("qz-sit", "Sit the paper", "Press Sit the paper on any quiz. Multiple-choice and essay papers both live here.", "quizzes", "quizzes-body"),
      step("qz-answer", "Answer every question", "Pick an option, or write your essay answer in your own words like an examination hall.", "quizzes"),
      step("qz-confidence", "Say how sure you are", "Mark your confidence before submitting. Sure-but-wrong answers are the most valuable ones to revise.", "quizzes"),
      step("qz-review", "Review, then make the next one", "Submit to see your score and review each answer. Press Upload document up here to generate a fresh examination from your material.", "upload", "quizzes-actions"),
    ],
  },
  "/academic": {
    id: "academic",
    label: "Academic intelligence",
    steps: [
      step("ac-enter", "Enter your courses", "Press Add result and type each course with its credits and grade, term by term. Or press Transcript to extract rows from a file, then review them before saving.", "academic", "academic-actions"),
      step("ac-read", "Read your CGPA", "Your estimated CGPA, latest term GPA and target live at the top. It is credit-weighted: quality points divided by included credits.", "academic", "academic-metrics"),
      step("ac-fgpa", "CGPA or FGPA?", "In the Settings tab here, choose straight CGPA or FGPA weighted 1:1:2:2 if your school weights Levels 300 and 400 double. Confirm your school rules first.", "academic", "academic-tabs"),
      step("ac-plan", "Plan the climb", "Predictions shows the average you need over remaining credits to hit a target, and Improvement plan turns weak spots into planner tasks.", "academic", "academic-tabs"),
    ],
  },
  "/textbook": {
    id: "textbook",
    label: "Textbook",
    steps: [
      step("tb-upload", "Bring a document", "Drop a PDF, PowerPoint or Excel file here. Colosseum reads it once and builds a structured chapter.", "upload", "textbook-body"),
      step("tb-generate", "Generate the chapter", "Choose the course, then generate. Longer documents make longer chapters, and the credit cost is shown before you spend.", "textbook", "textbook-body"),
      step("tb-read", "Read and export", "Saved chapters open in a clean reader with sections, worked examples and review questions. Print or export markdown anytime.", "textbook", "textbook-body"),
      step("tb-file", "Filed under your course", "Chapters gather on the course shelf in Courses, beside the document they came from.", "courses", "nav-courses"),
    ],
  },
  "/assistant": {
    id: "assistant",
    label: "Study assistant",
    steps: [
      step("as-ask", "Ask in the box below", "Type a question, or attach a photo of notes or a diagram. A normal answer costs 1 assistant credit.", "assistant", "assistant-composer"),
      step("as-council", "Turn on AI Council", "Press the Council toggle and two models answer while Qwen judges which is stronger. Council costs 3 credits.", "assistant", "assistant-council"),
      step("as-history", "Your chats are kept", "History keeps your conversations so you can rename, search and continue them on any device.", "assistant"),
      step("as-eddy", "Or ask Eddy", "Ask Eddy up top inspects your materials and proposes a revision plan you approve before anything is spent. Its self-learning toggle is at the top of the panel, off by default.", "ask-eddy", "ask-eddy"),
    ],
  },
  "/courses": {
    id: "courses",
    label: "Courses",
    steps: [
      step("co-shelf", "One shelf per course", "Each course gathers its documents, chapters, decks and quizzes. Open a shelf to see everything for that course.", "courses", "courses-body"),
      step("co-create", "Create a course", "Press Create course up here and name it as your school does, with its code if you have one.", "courses", "courses-actions"),
      step("co-read", "Read documents inside", "PDFs open in Colosseum's reader, and you can pin them for offline reading on this device.", "courses", "courses-body"),
      step("co-unsorted", "Lost something?", "Anything without a course lands on the Unsorted shelf. File it from there and it moves to its course.", "courses", "courses-body"),
    ],
  },
  "/planner": {
    id: "planner",
    label: "Study planner",
    steps: [
      step("pl-add", "Add a study task", "Press Add a task up here, name it, attach its course and give it a due date.", "planner", "planner-actions"),
      step("pl-check", "Tick it off", "Press the circle beside a task when it is done. Completed tasks feed Eddy's pacing if you let him learn.", "planner", "planner-body"),
      step("pl-plan", "Let Eddy plan", "Ask Eddy for an exam plan and approved steps can land here as tasks you control.", "ask-eddy", "ask-eddy"),
      step("pl-sync", "Everywhere you study", "Tasks sync to your other devices and keep working offline. The sync pill tells you the honest state.", "offline-sync", "sync-pill"),
    ],
  },
  "/groups": {
    id: "groups",
    label: "Study groups",
    steps: [
      step("gr-create", "Create a group", "Press Create group up here, name it for your course, and you get an invite code for classmates.", "groups", "groups-actions"),
      step("gr-join", "Join with a code", "Classmate already made one? Press Join with code and enter the six characters they shared.", "groups", "groups-actions"),
      step("gr-share", "Share and discuss", "Inside the group room you can message, share links and attach PDFs or images for members.", "groups", "groups-body"),
      step("gr-private", "Members only", "Group content is visible to members. Your private decks, grades and chats never leak into a group.", "groups", "groups-body"),
    ],
  },
  "/settings": {
    id: "settings",
    label: "Settings",
    steps: [
      step("se-programme", "Your programme", "Set your programme here so coding answers and examples match what you study.", "settings", "settings-body"),
      step("se-sync", "Sync health", "The sync card shows each section's size and state, plus recovery options if a device copy ever looks wrong.", "offline-sync", "settings-body"),
      step("se-data", "Your data, your call", "Export everything as JSON, or delete your workspace or account. Destructive actions always ask first.", "settings", "settings-body"),
      step("se-tour", "Replay my tour", "Show me around restarts the full welcome tour. Every section also has its own Eddy guide button.", "ask-eddy", "settings-body"),
    ],
  },
};

export function sectionGuideForPath(pathname: string): SectionGuide | undefined {
  return SECTION_GUIDES[pathname];
}

/** Offer once per section per version; replay is always available. */
export function decideSectionGuide(
  state: GuideState | undefined,
  sectionId: string,
): "offer" | "none" {
  const entry = state?.sections?.[sectionId];
  if (entry && entry.version >= SECTION_GUIDE_VERSION) return "none";
  return "offer";
}

export function guideStateWithSection(
  previous: GuideState | undefined,
  sectionId: string,
  status: GuideStatus,
  now = new Date(),
): GuideState {
  return {
    // Section-first must not consume the main tour: version 0 means
    // the welcome tour has not been offered yet.
    status: previous?.status ?? "offered",
    version: previous?.version ?? 0,
    updatedAt: previous?.updatedAt ?? now.toISOString(),
    sections: {
      ...(previous?.sections ?? {}),
      [sectionId]: { status, version: SECTION_GUIDE_VERSION, updatedAt: now.toISOString() },
    },
  };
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
