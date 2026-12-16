import type { LocalDeck, LocalQuiz } from "./local-workspace";

/**
 * Legally free study material for students who do not have a textbook PDF
 * yet. Colosseum does not host copyrighted books; students bring their own
 * files, and these open libraries are a safe place to find material that
 * can be downloaded and turned into flashcards and quizzes.
 */
export const starterLibrary = [
  {
    title: "OpenStax",
    provider: "Rice University",
    description: "Free peer-reviewed textbooks for maths, science, business, and humanities. Download a PDF chapter and make a study set from it.",
    url: "https://openstax.org/subjects",
  },
  {
    title: "LibreTexts",
    provider: "LibreTexts Project",
    description: "Open textbooks and course material across STEM, social sciences, and humanities, readable online or downloadable.",
    url: "https://libretexts.org/",
  },
  {
    title: "Open Textbook Library",
    provider: "University of Minnesota",
    description: "A catalogue of openly licensed textbooks that are free to download and share.",
    url: "https://open.umn.edu/opentextbooks",
  },
  {
    title: "MIT OpenCourseWare",
    provider: "MIT",
    description: "Free lecture notes, assignments, and exams from real MIT courses — great practice material.",
    url: "https://ocw.mit.edu/",
  },
] as const;

export const SAMPLE_DECK_ID = "sample-deck-study-skills";
export const SAMPLE_QUIZ_ID = "sample-quiz-study-skills";

export function sampleDeck(): LocalDeck {
  return {
    id: SAMPLE_DECK_ID,
    title: "Sample: Study skills",
    course: "Getting started",
    createdAt: new Date().toISOString(),
    cards: [
      { id: "sample-card-1", front: "What is active recall?", back: "Testing yourself from memory instead of re-reading. It strengthens retention far more than highlighting." },
      { id: "sample-card-2", front: "What is spaced repetition?", back: "Reviewing material at increasing intervals, just before you would forget it." },
      { id: "sample-card-3", front: "Why interleave practice topics?", back: "Mixing related topics forces your brain to choose the right method, which improves transfer to exams." },
      { id: "sample-card-4", front: "What makes a good flashcard prompt?", back: "One specific question with a short, checkable answer — not a whole paragraph copied from the book." },
    ],
  };
}

export function sampleQuiz(): LocalQuiz {
  return {
    id: SAMPLE_QUIZ_ID,
    title: "Sample: How learning works",
    course: "Getting started",
    createdAt: new Date().toISOString(),
    questions: [
      {
        prompt: "Which study method usually produces the strongest long-term retention?",
        options: ["Re-reading the chapter", "Highlighting key lines", "Testing yourself from memory", "Copying notes neatly"],
        answer: 2,
      },
      {
        prompt: "Spaced repetition works because reviews happen…",
        options: ["All in one long session", "Just before you would forget", "Only the night before the exam", "While re-reading passively"],
        answer: 1,
      },
      {
        prompt: "A good flashcard prompt should…",
        options: ["Contain a whole paragraph", "Ask one specific question", "Have no clear answer", "Copy the textbook exactly"],
        answer: 1,
      },
    ],
  };
}
