import Link from "next/link";
import { ArrowLeft, ShieldCheck } from "lucide-react";
import { CONTACT_EMAIL } from "@/lib/site";

export const metadata = {
  title: "Privacy and data",
  alternates: { canonical: "/privacy" },
  description: "How Colosseum handles account, study group, academic, and AI-assisted learning data.",
};

export default function PrivacyPage() {
  return (
    <main className="privacy-page">
      <div className="privacy-content">
        <Link href="/welcome" className="privacy-back"><ArrowLeft size={15} /> Colosseum</Link>
        <div className="privacy-heading-icon"><ShieldCheck size={21} /></div>
        <p className="privacy-eyebrow">YOUR DATA, EXPLAINED</p>
        <h1>Privacy at Colosseum</h1>
        <p className="privacy-lede">This page describes what the current Colosseum app stores and when information leaves the app. Last updated December 26, 2026.</p>

        <section><h2>Information stored</h2><p>Your account is managed by Supabase Auth. Colosseum receives your account identifier, email address, and the display name you choose. Sign-in and recovery use authentication cookies in your browser.</p><p>Study group names, memberships, invite records, messages, and shared attachments are stored in Supabase. Group content is available to that group’s members. Do not post private information in a group conversation.</p><p>Academic records you choose to save are stored in your Supabase account and are intended to be private to you. A small set of administrators can see aggregate service statistics; the admin dashboard is designed not to show students’ grades or private chat contents.</p><p>Your study workspace — courses, planner tasks, flashcards and their review ratings, quizzes, textbook chapters, resource-list details, assistant chat history, and study settings — is stored in your Supabase account, private to you under row-level security, so it syncs between devices you sign in on. A copy is also kept in each browser, scoped to the signed-in account so another account on the same browser does not inherit it, which is what makes offline studying work; changes made offline sync when you reconnect. Deleting an item syncs that deletion to your other devices. PDFs you pin for offline reading are the exception: those copies stay on the device you pinned them on and are removed when you sign out there.</p></section>

        <section><h2>When AI features process your content</h2><p>If you send a question to the study assistant, the conversation text included in that request is sent from Colosseum’s server to Google Gemini to generate a response. If Gemini is unavailable or its usage limit is reached, the same conversation may instead be sent to Groq, a fallback AI provider, so the assistant can still reply. If you turn on AI Council for a question, that conversation is also sent to Groq-hosted models (GPT-OSS, which answers alongside Gemini, and Qwen, which judges and compares their answers). Assistant conversations are saved to chat history in your account so you can reopen them on any device you sign in on. Academic records, grades, and files are not sent to Groq. The app requests non-stored interactions where supported. Google’s Gemini API documentation says prompts and responses may be retained for 55 days for abuse monitoring. Google’s data use for product improvement differs between its free and paid API services. The assistant runs on Colosseum&rsquo;s own API keys, not yours; even so, avoid sending sensitive personal information or grades to the assistant. See <a href="https://ai.google.dev/gemini-api/docs/usage-policies" target="_blank" rel="noopener noreferrer">Google’s Gemini API data handling information</a>.</p><p>If you ask Colosseum to create a study set or a textbook chapter from a textbook PDF, the PDF remains in your private Supabase library and a temporary copy is uploaded to Gemini for processing. Colosseum requests deletion of the Gemini file after processing. Google says Files API uploads are automatically deleted within 48 hours; see <a href="https://ai.google.dev/gemini-api/docs/files" target="_blank" rel="noopener noreferrer">Google’s Files API documentation</a>.</p><p>If you use transcript extraction, the selected transcript file or pasted text is sent to Gemini for extraction. Colosseum returns suggested rows for you to review. They are not saved to your academic record unless you choose to save them. Redact your name, student ID, and other details that are not needed for extraction.</p><p>AI output can be incomplete or wrong. Review study materials and every extracted academic value before relying on or saving them.</p></section>

        <section><h2>Security and access</h2><p>Colosseum uses Supabase authentication, row-level database policies, private file storage, and server-side API credentials. AI endpoints require a signed-in account and enforce per-account hourly usage limits. The service also sends browser security headers and uses HTTPS on its hosted deployment.</p><p>Study group content is shared with group members; private academic records should only be accessed through your account. Use a unique password, keep your email account secure, and enable two-step verification in Settings when available.</p></section>

        <section><h2>Your choices</h2><p>You can delete individual items in the app and the deletion syncs to your other devices, or remove your whole synced study workspace from Settings. You can remove academic records through Academic Intelligence. Group members and group administrators can manage some group messages and attachments according to their role.</p><p>Colosseum does not currently provide a self-serve account deletion control. Deleting your account also deletes your synced study workspace. To request account deletion or ask a privacy question, email <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>. Some records may remain in provider backups for a limited period after deletion, subject to the providers’ retention practices.</p></section>

        <section><h2>Service providers and changes</h2><p>Colosseum uses Supabase for authentication, database, and file storage; Google Gemini for the AI features you choose to use, with Groq as a fallback for study-assistant questions when Gemini is unavailable and as a member of the optional AI Council; and Render for app hosting. Their systems process data as needed to provide those services under their own terms and privacy practices.</p><p>This summary describes the current application behavior and may change as Colosseum develops. For help, contact <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.</p></section>

        <div className="privacy-actions"><Link href="/welcome">Back to Colosseum</Link><Link href="/login">Sign in</Link><Link href="/help">Help</Link><Link href="/terms">Terms</Link></div>
      </div>
    </main>
  );
}
