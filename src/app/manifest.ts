import type { MetadataRoute } from "next";

/**
 * PWA manifest. Icons are generated in code (src/app/icons/[size]/route.tsx)
 * from the same arch mark as /icon.svg, so no binary assets ship in source.
 * start_url is the dashboard; offline, the service worker serves the
 * offline fallback there with links into the cached study routes.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Colosseum — Academic workspace",
    short_name: "Colosseum",
    description:
      "Study groups, flashcards, quizzes, textbook chapters and private academic tracking — with offline study from this device.",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#0a0f0c",
    theme_color: "#0a0f0c",
    categories: ["education", "productivity"],
    icons: [
      { src: "/icons/192", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/512", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/512-maskable", sizes: "512x512", type: "image/png", purpose: "maskable" },
      { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
    ],
    shortcuts: [
      { name: "Flashcards", url: "/flashcards", description: "Review your decks, including offline" },
      { name: "Courses", url: "/courses", description: "Your course shelves and documents" },
      { name: "Quizzes", url: "/quizzes", description: "Sit a practice paper" },
    ],
  };
}
