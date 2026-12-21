import Link from "next/link";
import Image from "next/image";
import { CONTACT_EMAIL } from "@/lib/site";

export const metadata = {
  title: "Page not found",
  description: "That Colosseum page does not exist. Head back to the homepage, sign in, or get help.",
};

export default function NotFound() {
  return (
    <main className="not-found">
      <Image src="/colosseum-mark.png" width={389} height={292} alt="" style={{ width: 54, height: "auto" }} />
      <p className="privacy-eyebrow">404 — PAGE NOT FOUND</p>
      <h1>That page doesn&apos;t exist.</h1>
      <p>
        The link may be mistyped or out of date. Nothing is wrong with your account — pick a
        way back below, or email <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> if a
        Colosseum link sent you here.
      </p>
      <div className="privacy-actions">
        <Link href="/welcome">Colosseum home</Link>
        <Link href="/login">Sign in</Link>
        <Link href="/help">Help</Link>
      </div>
    </main>
  );
}
