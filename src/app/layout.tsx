import type { Metadata } from "next";
import { AppShell } from "@/components/app-shell";
import "./globals.css";
import "./sections.css";
import "./welcome.css";
import "./group-chat.css";
import "./admin.css";
import "./academic-intelligence.css";
import "./privacy.css";
import "./mobile-responsive.css";

export const metadata: Metadata = {
  title: "Colosseum — Academic workspace",
  description: "Study groups, course materials, and private academic tracking in one workspace.",
  icons: { icon: "/colosseum-mark.png", shortcut: "/colosseum-mark.png" },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
