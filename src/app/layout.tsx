import type { Metadata } from "next";
import { AppShell } from "@/components/app-shell";
import "./globals.css";
import "./sections.css";
import "./brand.css";
import "./ui-refinement.css";
import "./welcome.css";
import "./group-chat.css";
import "./admin.css";

export const metadata: Metadata = {
  title: "Colosseum — Your academic workspace",
  description: "Collaborate, learn and understand your academic progress in one private workspace.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body><AppShell>{children}</AppShell></body></html>;
}
