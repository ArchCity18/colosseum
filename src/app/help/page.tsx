import Link from "next/link";
import { ArrowLeft, CircleHelp } from "lucide-react";
import { CONTACT_EMAIL } from "@/lib/site";

export const metadata = {
  title: "Help and support",
  description:
    "Get help with Colosseum sign-in, confirmation emails, password resets, study groups, and your data — no account needed.",
  alternates: { canonical: "/help" },
};

export default function HelpPage() {
  return (
    <main className="privacy-page">
      <div className="privacy-content">
        <Link href="/welcome" className="privacy-back"><ArrowLeft size={15} /> Colosseum</Link>
        <div className="privacy-heading-icon"><CircleHelp size={21} /></div>
        <p className="privacy-eyebrow">HELP &amp; SUPPORT</p>
        <h1>Help with Colosseum</h1>
        <p className="privacy-lede">
          You do not need an account to read this page. If you are locked out or something is not
          working, start here — and if you are still stuck, email{" "}
          <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> and a human will reply.
        </p>

        <section>
          <h2>Lost? Let Eddy show you around</h2>
          <p>
            Eddy, Colosseum&rsquo;s study agent, gives a one-minute tour of where
            everything lives — dashboard, uploads, flashcards and quizzes, the
            assistant and AI Council, courses, offline sync, credits, and Ask
            Eddy itself. New students get it on first sign-in; everyone else can
            replay it anytime.{" "}
            <Link href="/?guide=1">Show me around</Link> (sign in first if asked),
            or tap <strong>Show me around</strong> inside Ask Eddy or in Settings.
          </p>
        </section>

        <section>
          <h2>My confirmation email never arrived</h2>
          <p>
            After creating an account, Colosseum emails you a confirmation link before the account
            is enabled. Check your spam or junk folder first, and make sure you signed up with the
            email address you are checking. The link can expire; if it has, go to{" "}
            <Link href="/login?mode=signup">create account</Link> and sign up again with the same
            email to get a fresh link. Still nothing after a few minutes? Email{" "}
            <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> from the address you signed up
            with and we will sort it out.
          </p>
        </section>

        <section>
          <h2>I cannot sign in</h2>
          <p>
            Double-check the email address and password, and remember passwords are case-sensitive.
            If you created your account with Google, use <strong>Continue with Google</strong> on
            the <Link href="/login">sign-in page</Link> with the same Google account — an
            email-and-password sign-in will not work for a Google-created account unless you also
            set a password. If Google sign-in fails or loops back to the sign-in page, try again in
            a private/incognito window to rule out a stale browser session, then contact us if it
            keeps happening.
          </p>
        </section>

        <section>
          <h2>I forgot my password</h2>
          <p>
            Go to <Link href="/login?mode=reset">reset password</Link>, enter your account email,
            and we will send a single-use reset link. Check spam if it does not arrive. The link
            expires, so use it soon after it arrives; you can always request another one.
          </p>
        </section>

        <section>
          <h2>Two-step verification is asking for a code</h2>
          <p>
            If you turned on two-step verification, Colosseum asks for a code from your
            authenticator app after your password. Open the app, find the Colosseum entry, and
            enter the current 6-digit code — codes refresh every 30 seconds, so if one is
            rejected, wait for the next. Lost your authenticator? Email{" "}
            <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> from your account email so we
            can verify it is you and help you back in.
          </p>
        </section>

        <section>
          <h2>Where is my data stored?</h2>
          <p>
            Your account, study groups, messages, shared files, and saved academic records live in
            your Colosseum account. Your study workspace — courses, planner tasks, flashcards and
            their ratings, quizzes, textbook chapters, resource-list details, and assistant chat
            history — syncs to your account too, so signing in on another device brings it with
            you; a copy also stays on each device so studying keeps working offline, and changes
            made offline sync when you reconnect. Deleting an item deletes it on your other
            devices as well. The one exception is documents you pin for offline reading: those copies
            stay on the device you pinned them on. The <Link href="/privacy">privacy policy</Link>{" "}
            explains this in full.
          </p>
        </section>

        <section>
          <h2>AI limits and answers</h2>
          <p>
            Colosseum is free, with hourly fair-use limits on AI features: up to 40 study-assistant
            credits, 12 document credits (1 per flashcard/quiz study set, 2 per textbook chapter, from a PDF, PowerPoint or Excel file), and 8 transcript extractions per hour. A normal
            assistant question uses 1 credit; an AI Council question, where Gemini and GPT-OSS answer and
            Qwen judges and compares them, uses 3 credits; an Eddy run uses 2 credits. If you use up
            your own credits, they reset at the top of the next hour. Separately, Colosseum’s shared
            AI provider has its own limit: if that is reached, generation can pause even though you
            still have credits left, and the message will say it is the provider limit — not your
            credits — and what, if anything, was charged or refunded for that attempt. Try again later. Assistant conversations are saved to chat history in your account (up to 50 chats, oldest removed first) and sync between your devices. AI answers, flashcards, and extracted transcript rows
            can be wrong — always review them before relying on them or saving them to your
            academic record.
          </p>
        </section>

        <section>
          <h2>Photos and document markdown</h2>
          <p>
            In the study assistant you can attach or take a photo of notes, a textbook page or a
            diagram (circuit, graph, flowchart, table, geometry, handwriting). Your photo is
            compressed on your device and sent to Google Gemini once, which converts it to
            markdown text — diagrams become their native structure, like a circuit netlist or a
            graph data table. The assistant answers from that markdown, which you can view in the
            chat. A photo question costs the same as a text one: 1 assistant credit, or 3 with AI
            Council. Your photo is never sent to Groq or Qwen; with AI Council on, the extracted
            markdown text (not the photo) goes to those models only if you tick the consent box
            for that photo. If the photo is too blurry to read reliably, Colosseum shows you the
            markdown and asks for a clearer photo instead of guessing.
          </p>
          <p>
            Documents in your library — PDF, PowerPoint (PPTX) and Excel (XLSX), up to 50 MB
            each, types can mix in one batch — also get a canonical markdown version: open
            Courses, find the document and choose <strong>Markdown</strong> to view, edit or
            correct it, or convert it. Slides become slide headings with bullets, tables and
            speaker notes; sheets become tables with formulas shown beside their cached values.
            Conversion runs on Colosseum’s server and uses no AI credits; macro-enabled files
            (.pptm/.xlsm) are refused and macros never run. Flashcards, quizzes and textbook
            chapters read the markdown when it is good enough — cheaper and correctable. A PDF
            falls back to the original file when its markdown is weak (for example scanned
            PDFs); a PowerPoint/Excel original is never uploaded to a model, so weak markdown
            pauses generation with no charge until you correct it. The original always stays in
            your library, downloadable unchanged. Saved markdown syncs between your devices and
            reads/edits offline; converting and photo questions need a connection.
          </p>
        </section>

        <section>
          <h2>Eddy and self-learning</h2>
          <p>
            Tap <strong>Ask Eddy</strong> at the top of any page, or open <strong>Eddy</strong> in the study assistant (try <strong>Ask Eddy to prepare me for my exam</strong>). Eddy
            inspects your own materials, due flashcards and weak topics, then proposes a dated revision
            plan. A run costs 2 assistant credits including those read-only checks, runs at most 8 steps,
            and you set a credit budget before it starts. Anything that writes or spends — creating tasks,
            generating a study set (1 document credit) or textbook chapter (2), an AI Council explanation
            (3 assistant credits, topic text only) — appears on an approval card showing the exact action
            and cost, and nothing runs until you approve. Each approval is bound to that exact action
            (including whether Eddy proposed it after reading your materials), works once — Colosseum
            confirms that on the server before it runs, so approving needs a connection and another
            tab or device cannot replay it — and expires after 15 minutes. Declining costs nothing
            and works offline. Eddy is not
            fine-tuned: it uses a knowledge pack about Colosseum, tools over your workspace, and a checked
            harness, and every run leaves an audit log (kind, counts, costs, approvals — no topics,
            labels or document content) you can read in the panel.
          </p>
          <p>
            With your consent, Eddy also learns your patterns: preferred explanation style, topic
            mastery from your quiz and flashcard results, exam dates, how plan pacing should adjust when
            tasks slip, and your corrections and feedback. It is not trained on your documents and never
            learns across students. Open <strong>What Eddy has learned</strong> to see, forget
            individual items, or forget everything; turning consent off stops all learning and memory use.
            Learned data syncs with your workspace, is included in account export, and is deleted with
            your account.
          </p>
        </section>

        <section>
          <h2>Delete my account or export my data</h2>
          <p>
            Go to <Link href="/settings">Settings</Link> and use{" "}
            <strong>Export or delete your account</strong>. The export downloads a JSON file with
            your account details, synced study workspace, saved academic records, stored-file list
            and group memberships (download documents you want to keep from your library too — the export
            lists files, it does not embed them). Deleting your account is permanent, needs a
            sign-in from the last 30 minutes, and removes your profile, workspace, academic
            records, stored files, group messages and uploads, and decks and quizzes you own. A
            group you created passes to its oldest other admin or member; a group only you are in
            is deleted. Stuck? Email <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> from
            your account email. Some records may remain in provider backups for a limited period
            after deletion.
          </p>
        </section>

        <section>
          <h2>Still stuck?</h2>
          <p>
            Email <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> with what you were trying
            to do and what happened instead. Screenshots help. Please do not send your password —
            we will never ask for it.
          </p>
        </section>

        <section>
          <h2>Studying offline</h2>
          <p>
            After you have opened Colosseum online once on a device, your flashcard decks, quizzes,
            textbook chapters and course shelves keep working without a connection, and progress you
            make offline is saved on that device and syncs to your account when you reconnect. On a course shelf,{" "}
            <strong>Make available offline</strong> pins a document to the device: PDFs read
            offline as PDFs, PowerPoint/Excel files read offline as their markdown with the
            pinned original available to download. Recently opened PDFs (up to 25 MB) are kept
            automatically, within a 200 MB offline
            budget. Offline copies belong to your account on that device and are removed when you
            sign out. Generation, uploads, photo questions, document-to-markdown conversion, the study assistant, AI Council and study groups need a
            connection. Browsers can still clear site storage under storage pressure, so keep
            anything irreplaceable in your private library online as well.
          </p>
        </section>

        <div className="privacy-actions">
          <Link href="/welcome">Back to Colosseum</Link>
          <Link href="/login">Sign in</Link>
          <Link href="/terms">Terms</Link>
          <Link href="/privacy">Privacy policy</Link>
        </div>
      </div>
    </main>
  );
}
