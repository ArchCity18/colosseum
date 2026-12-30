import Link from "next/link";
import { ArrowLeft, Scale } from "lucide-react";
import { CONTACT_EMAIL } from "@/lib/site";

export const metadata = {
  title: "Terms of use",
  description:
    "The plain-language terms for using Colosseum: your content, acceptable use, academic integrity, AI answers, and free fair-use limits.",
  alternates: { canonical: "/terms" },
};

export default function TermsPage() {
  return (
    <main className="privacy-page">
      <div className="privacy-content">
        <Link href="/welcome" className="privacy-back"><ArrowLeft size={15} /> Colosseum</Link>
        <div className="privacy-heading-icon"><Scale size={21} /></div>
        <p className="privacy-eyebrow">TERMS OF USE</p>
        <h1>Terms for using Colosseum</h1>
        <p className="privacy-lede">
          Colosseum is a free study workspace built and run by an independent student developer.
          By creating an account or using Colosseum, you agree to these terms and the{" "}
          <Link href="/privacy">privacy policy</Link>. Last updated December 30, 2026.
        </p>

        <section>
          <h2>Your account</h2>
          <p>
            Keep your sign-in details to yourself and use a unique password. You are responsible
            for activity under your account. If you think someone else has accessed it, change
            your password and email <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
          </p>
        </section>

        <section>
          <h2>Your content stays yours</h2>
          <p>
            Notes, files, messages, flashcards, and academic records you add remain yours.
            Colosseum only stores and processes them to provide the features you use — for
            example, showing a file you shared to members of your study group, or sending a
            document you chose to an AI provider to generate flashcards. We do not claim
            ownership of your content and we do not sell it.
          </p>
          <p>
            Only upload or share material you have the right to use. If you share a textbook or
            other copyrighted work in a study group, that is your decision and your
            responsibility. The free starter library links openly licensed material from
            providers such as OpenStax, LibreTexts, MIT OpenCourseWare, and the Open Textbook
            Library; those providers are not affiliated with Colosseum and do not endorse it,
            and their material remains under their own licences.
          </p>
        </section>

        <section>
          <h2>Acceptable use</h2>
          <p>
            Do not use Colosseum to harass or impersonate anyone, share other people&apos;s
            private information (including their grades or transcripts) without their permission,
            distribute malware, probe or attack the service or other accounts, scrape it at
            scale, or break the law. Study-group admins may remove content or members from their
            groups.
          </p>
        </section>

        <section>
          <h2>Academic integrity</h2>
          <p>
            Colosseum is for learning: understanding topics, practising with flashcards and
            quizzes, and tracking your own progress. Do not use it to cheat — for example, to
            complete an exam, assignment, or other assessed work in a way your school or
            university forbids. Your institution&apos;s rules apply to you, and you are
            responsible for following them.
          </p>
        </section>

        <section>
          <h2>AI answers can be wrong</h2>
          <p>
            The study assistant, generated flashcards and quizzes, and transcript extraction use
            AI models (Google Gemini, with Groq-hosted models as a fallback for assistant questions and as members of the optional AI Council, where Gemini and GPT-OSS answer independently and Qwen judges and compares them). Their
            output can be incomplete or incorrect. Review everything before relying on it, and
            check extracted transcript rows against your official record before saving them.
            Colosseum is a study aid, not a substitute for your lecturers, textbooks, or your
            university&apos;s official records — GPA and classification figures here are
            estimates, not official results.
          </p>
        </section>

        <section>
          <h2>Free, with fair-use limits</h2>
          <p>
            Colosseum is free to use. To keep it free and working for everyone, AI features have
            hourly per-account limits: up to 40 study-assistant credits (1 per question, 3 per AI Council question, 2 per Eddy run including its read-only checks; Eddy write/spend actions run only after your approval at the stated cost), 12 document credits (1 per flashcard/quiz study set, 2 per textbook chapter, from a PDF, PowerPoint or Excel file), and 8 transcript extractions per hour. Separately, Colosseum’s shared AI provider has its own limit: if that is reached, generation can pause even though you still have credits left, and the app will say it is the provider limit — not your credits — and state what, if anything, was charged or refunded for that attempt. Limits may change as costs and capacity
            change; if they do, this page will be updated. Colosseum is provided as-is, without
            a guarantee that it will always be available or error-free, and features may change
            or be removed as the product develops.
          </p>
        </section>

        <section>
          <h2>Where your data lives</h2>
          <p>
            Your study workspace (courses, planner tasks, flashcards, quizzes, textbook chapters,
            resource-list details, assistant chat history) syncs to your account between devices,
            with a copy kept on each device for offline use; deleting an item deletes it
            everywhere you are signed in. Documents pinned for offline reading stay on that device.
            Sync is best-effort — keep your own copies of anything you cannot afford to lose. The <Link href="/privacy">privacy policy</Link> describes storage, AI data
            flow, and deletion in detail. You can export your data (a JSON file listing your
            stored files, not embedding them) or delete your account yourself in{" "}
            <Link href="/settings">Settings</Link>; deletion is permanent, needs a recent sign-in,
            removes your content and stored files, and passes a group you created to its oldest
            other admin or member. Email <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>{" "}
            if you need help with either.
          </p>
        </section>

        <section>
          <h2>Suspension and termination</h2>
          <p>
            Accounts that break these terms — for example, abusing other students, attacking the
            service, or repeatedly sharing material they have no right to share — may be
            suspended or closed. You may stop using Colosseum at any time and delete your account
            yourself in Settings, or email us for help.
          </p>
        </section>

        <section>
          <h2>Changes and contact</h2>
          <p>
            These terms may be updated as Colosseum develops; the date above will change when
            they do, and continuing to use Colosseum after an update means you accept the new
            terms. Questions about these terms:{" "}
            <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>. See also{" "}
            <Link href="/help">help and support</Link>.
          </p>
        </section>

        <div className="privacy-actions">
          <Link href="/welcome">Back to Colosseum</Link>
          <Link href="/login">Sign in</Link>
          <Link href="/help">Help</Link>
          <Link href="/privacy">Privacy policy</Link>
        </div>
      </div>
    </main>
  );
}
