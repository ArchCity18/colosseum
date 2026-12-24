import type { Metadata } from "next";
import { Fraunces, Inter } from "next/font/google";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const fraunces = Fraunces({ subsets: ["latin"], variable: "--font-display", display: "swap" });
import { AppShell } from "@/components/app-shell";
import { OfflineProvider } from "@/components/offline-provider";
import { SITE_URL } from "@/lib/site";
import "./globals.css";
import "./sections.css";
import "./welcome.css";
import "./group-chat.css";
import "./admin.css";
import "./academic-intelligence.css";
import "./privacy.css";
import "./mobile-responsive.css";
import "./design.css";
import "./modern.css";
import "./offline.css";

export const viewport = {
  themeColor: "#0a0f0c",
};

export const metadata: Metadata = {
  applicationName: "Colosseum",
  appleWebApp: { capable: true, title: "Colosseum", statusBarStyle: "black-translucent" },
  metadataBase: new URL(SITE_URL),
  title: {
    default: "Colosseum — Academic workspace",
    template: "%s | Colosseum",
  },
  description: "Study groups, course materials, and private academic tracking in one workspace.",
  alternates: { canonical: "/welcome" },
  openGraph: {
    type: "website",
    siteName: "Colosseum",
    title: "Colosseum — Study together. Keep your grades yours.",
    description:
      "Study groups, flashcards, and private academic tracking in one calm workspace.",
    url: "/welcome",
  },
  twitter: {
    card: "summary_large_image",
    title: "Colosseum — Study together. Keep your grades yours.",
    description:
      "Study groups, flashcards, and private academic tracking in one calm workspace.",
  },
  icons: { icon: "/icon.svg", shortcut: "/favicon.ico", apple: "/colosseum-mark.png" },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${inter.variable} ${fraunces.variable}`}>
      <body>
        <OfflineProvider><AppShell>{children}</AppShell></OfflineProvider>
      </body>
    </html>
  );
}
