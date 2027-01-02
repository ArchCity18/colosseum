import type { Metadata } from "next";
import { headers } from "next/headers";

export const dynamic = "force-dynamic"; // nonce CSP needs per-request rendering
import { Fraunces, Inter } from "next/font/google";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const fraunces = Fraunces({ subsets: ["latin"], variable: "--font-display", display: "swap" });
import { AppShell } from "@/components/app-shell";
import { OfflineProvider } from "@/components/offline-provider";
import { WorkspaceSyncProvider } from "@/components/workspace-sync-provider";
import { SITE_URL } from "@/lib/site";
import "./globals.css";
import "./sections.css";
import "./welcome.css";
import "./group-chat.css";
import "./admin.css";
import "./academic-intelligence.css";
import "./privacy.css";
import "./design.css";
import "./modern.css";
import "./offline.css";
import "./workspace-sync.css";
// Study surfaces polish (textbook/flashcards/quizzes/PDF/courses).
// Loaded late, but before the responsive layer below so phone
// tap-target and overflow guards still win.
import "./agent.css";
import "./study-ui.css";
import "./document-markdown.css";
// Responsive finishing layer loads last so its media queries win over
// the design/modern layers it refines on small screens.
import "./eddy-guide.css";
import "./motion.css";
import "./mobile-responsive.css";

export const viewport = {
  width: "device-width",
  initialScale: 1,
  // Let the layout use the full screen on notched phones; the CSS
  // pays it back with env(safe-area-inset-*) padding where it matters.
  viewportFit: "cover" as const,
  // Browser chrome matches the theme the student actually gets:
  // cream in light mode, near-black green in dark mode.
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f6f5f0" },
    { media: "(prefers-color-scheme: dark)", color: "#0a0f0c" },
  ],
};

export const metadata: Metadata = {
  applicationName: "Colosseum",
  appleWebApp: { capable: true, title: "Colosseum", statusBarStyle: "black-translucent" },
  metadataBase: new URL(SITE_URL),
  title: {
    default: "Colosseum — Academic workspace",
    template: "%s | Colosseum",
  },
  description: "Eddy exam agent, photo questions, Textbook Mode, documents, offline sync, study groups, and private academic tracking in one workspace.",
  alternates: { canonical: "/welcome" },
  openGraph: {
    type: "website",
    siteName: "Colosseum",
    title: "Colosseum — Study together. Keep your grades yours.",
    description:
      "Meet Eddy, the approval-gated exam agent — plus photo questions, Textbook Mode, offline sync, and private academic tracking.",
    url: "/welcome",
  },
  twitter: {
    card: "summary_large_image",
    title: "Colosseum — Study together. Keep your grades yours.",
    description:
      "Meet Eddy, the approval-gated exam agent — plus photo questions, Textbook Mode, offline sync, and private academic tracking.",
  },
  icons: { icon: "/icon.svg", shortcut: "/favicon.ico", apple: "/colosseum-mark.png" },
};

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html lang="en" className={`${inter.variable} ${fraunces.variable}`} suppressHydrationWarning>
      <head>
        {/* Resolve the theme before first paint: the student's saved
            choice wins, otherwise their system preference. Without this
            the public pages painted dark (or flashed) before AppShell's
            effect ran, so light-mode students met a dark front door. */}
        <script nonce={nonce}
          dangerouslySetInnerHTML={{
            __html:
              "try{var t=localStorage.getItem('colosseum.theme');" +
              "if(t!=='dark'&&t!=='light'){t=window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}" +
              "document.documentElement.dataset.theme=t}catch(e){document.documentElement.dataset.theme='light'}",
          }}
        />
      </head>
      <body>
        <OfflineProvider><WorkspaceSyncProvider><AppShell>{children}</AppShell></WorkspaceSyncProvider></OfflineProvider>
      </body>
    </html>
  );
}
