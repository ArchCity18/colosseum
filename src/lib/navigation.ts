export const navigation = [
  { label: "Overview", href: "/", icon: "LayoutDashboard", section: "workspace" },
  { label: "Study groups", href: "/groups", icon: "UsersRound", section: "workspace" },
  { label: "Courses", href: "/courses", icon: "BookOpen", section: "workspace" },
  { label: "Resources", href: "/resources", icon: "FolderOpen", section: "workspace" },
  { label: "Textbook", href: "/textbook", icon: "BookOpenText", section: "workspace" },
  { label: "Flashcards", href: "/flashcards", icon: "Layers3", section: "workspace" },
  { label: "Quizzes", href: "/quizzes", icon: "ClipboardCheck", section: "workspace" },
  { label: "AI study assistant", href: "/assistant", icon: "Sparkles", section: "workspace" },
  { label: "Academic intelligence", href: "/academic", icon: "ChartNoAxesCombined", section: "intelligence" },
  { label: "Study planner", href: "/planner", icon: "CalendarDays", section: "intelligence" },
] as const;
