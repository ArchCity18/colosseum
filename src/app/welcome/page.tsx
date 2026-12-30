import Link from "next/link";
import Image from "next/image";
import {
  ArrowRight,
  BookOpen,
  Bot,
  Camera,
  ChartNoAxesCombined,
  Check,
  CloudOff,
  FileText,
  Layers3,
  Lock,
  MessageSquare,
  ShieldCheck,
  Sparkles,
  UsersRound,
} from "lucide-react";
import { WelcomeMotion } from "@/components/welcome-motion";
import { CONTACT_EMAIL } from "@/lib/site";

export const metadata = {
  title: { absolute: "Colosseum — Study together. Keep your grades yours." },
  description:
    "Meet Eddy, Colosseum’s approval-gated exam agent, plus photo questions, Textbook Mode, PDF/PPTX/XLSX study sets, offline sync, and private academic tracking. Free to use, no API key needed.",
  alternates: { canonical: "/welcome" },
};

const steps = [
  {
    title: "Bring your material",
    copy: "Upload a textbook chapter PDF, lecture PowerPoint or Excel workbook, or start from the free starter library of open textbooks.",
  },
  {
    title: "Turn it into practice",
    copy: "Generate flashcards and a quiz from a chapter — sized to its length, with case-study questions — then review with spaced repetition that adapts to you.",
  },
  {
    title: "Study together, privately",
    copy: "Share rooms and files with classmates while your grades and academic record stay yours alone.",
  },
];

const features = [
  {
    icon: Bot,
    title: "Meet Eddy, your exam-prep agent",
    copy: "Ask Eddy to inspect your own materials, due flashcards and weak topics, then propose a dated revision plan. Anything that writes or spends waits for your approval at the exact stated cost — declining costs nothing.",
    span: "wide",
  },
  {
    icon: Camera,
    title: "Photo questions",
    copy: "Photograph notes, a textbook page or a diagram. Gemini turns it into markdown you can check, then answers from that text — the photo itself is never sent to Groq or Qwen.",
    span: "",
  },
  {
    icon: BookOpen,
    title: "Textbook Mode",
    copy: "Turn a chapter into a structured textbook chapter with sections and pause-and-recall checkpoints, instead of a wall of extracted text.",
    span: "",
  },
  {
    icon: FileText,
    title: "PDF, PowerPoint & Excel documents",
    copy: "Bring a PDF, lecture PPTX or Excel workbook. Colosseum converts it to editable markdown on its own server, then builds flashcards, a quiz or a chapter from it.",
    span: "",
  },
  {
    icon: Layers3,
    title: "Spaced repetition + confidence calibration",
    copy: "Rate how well you remembered and Colosseum schedules the next review. Say how sure you were, and it shows where confidence and correctness disagree — your highest-value reviews.",
    span: "",
  },
  {
    icon: CloudOff,
    title: "Offline, then synced",
    copy: "Decks, quizzes, chapters and course shelves keep working without a connection, and pin documents for offline reading. Progress made offline syncs to your account when you reconnect, on phone and laptop alike.",
    span: "wide",
  },
  {
    icon: UsersRound,
    title: "Shared study rooms",
    copy: "Course groups with live chat, reactions, links, and PDF or image attachments. Invite classmates with a code you can revoke anytime.",
    span: "",
  },
  {
    icon: Sparkles,
    title: "AI study assistant & Council",
    copy: "Ask questions and get step-by-step explanations, or turn on AI Council: Gemini and GPT-OSS answer independently and Qwen judges where they agree and differ.",
    span: "",
  },
  {
    icon: ChartNoAxesCombined,
    title: "Academic Intelligence",
    copy: "GPA and CGPA tracking, transcript extraction, repeat policies, and target projections across terms.",
    span: "",
  },
  {
    icon: ShieldCheck,
    title: "Private by design",
    copy: "Two-step verification, hashed and revocable invite codes, and database-level privacy on every private record. Classmates see the room, never your grades.",
    span: "",
  },
];

const faqs = [
  {
    q: "Do I need my own books?",
    a: "You can bring your own course PDFs, PowerPoint slides and Excel workbooks, and the starter library links free, openly licensed textbooks you can download. Colosseum turns a chapter, deck or workbook into flashcards and a quiz for you.",
  },
  {
    q: "Can my classmates see my grades?",
    a: "No. Study groups are shared, but your academic record is private to your account, enforced by database row-level security — not just hidden in the interface.",
  },
  {
    q: "Do I need an AI API key?",
    a: "No. The assistant runs on Colosseum's own keys, with automatic fallback between models so it keeps working when one hits its limit.",
  },
  {
    q: "Does everything sync between my phone and laptop?",
    a: "Yes. Your account, study groups, saved academic records, and your study workspace — courses, planner tasks, flashcards, quizzes, textbook chapters, and assistant chats — sync between devices you sign in on, and keep working offline on each device. Only documents you pin for offline reading stay on the device you pinned them on. See the privacy policy for the full picture.",
  },
  {
    q: "How do I delete my account?",
    a: "In Settings, under Export or delete your account. You can download a JSON copy of your data first, then delete permanently — a group you created passes to its oldest other admin or member. The help page has the details.",
  },
  {
    q: "Is it free?",
    a: "Yes. Study groups, flashcards, quizzes, and academic tracking are free. AI features have hourly fair-use limits — up to 40 assistant credits per hour (1 per question, 3 per AI Council question, 2 per Eddy run), 12 document credits, and 8 transcript extractions per hour — so the free service keeps working for everyone. A shared AI provider limit can still pause generation even when you have credits left; Colosseum says so plainly when that happens.",
  },
];

function ProductPreview() {
  return (
    <div className="welcome-preview" aria-hidden="true">
      <div className="welcome-preview-window">
        <div className="welcome-preview-bar">
          <span /><span /><span />
          <em>colosseum — dashboard</em>
        </div>
        <div className="welcome-preview-body">
          <div className="welcome-preview-main">
            <p className="welcome-preview-greeting">Good evening, Ama</p>
            <div className="welcome-preview-stats">
              <div>
                <strong>3.72</strong>
                <small>CGPA</small>
              </div>
              <div>
                <strong>14</strong>
                <small>cards due today</small>
              </div>
              <div>
                <strong>3</strong>
                <small>study groups</small>
              </div>
            </div>
            <div className="welcome-preview-card">
              <span className="welcome-preview-eyebrow">FLASHCARD · BIOLOGY</span>
              <p>What does the mitochondria produce?</p>
              <div className="welcome-preview-ratings">
                <span>Again</span><span>Hard</span><span className="is-good">Good</span>
              </div>
            </div>
          </div>
          <div className="welcome-preview-side">
            <p className="welcome-preview-side-title"><MessageSquare size={13} /> BIO 201 study room</p>
            <div className="welcome-bubble">Chapter 4 summary is up</div>
            <div className="welcome-bubble is-mine">Quiz me on respiration?</div>
            <div className="welcome-bubble">On it — deck shared</div>
            <div className="welcome-bubble is-mine">You are a lifesaver</div>
            <div className="welcome-bubble">Review session at 7?</div>
            <p className="welcome-preview-lock"><Lock size={12} /> Grades stay private</p>
          </div>
        </div>
      </div>
      <div className="welcome-preview-badge">
        <ShieldCheck size={15} />
        <span><strong>Private by design</strong><small>Row-level security on every record</small></span>
      </div>
    </div>
  );
}

export default function WelcomePage() {
  return (
    <main className="welcome-page">
      <WelcomeMotion />
      <header className="welcome-nav-wrap">
        <nav className="welcome-nav">
          <Link href="/welcome" className="welcome-brand" aria-label="Colosseum home">
            <span className="welcome-brand-mark">
              <Image src="/colosseum-mark.png" width={389} height={292} alt="" priority />
            </span>
            <span className="welcome-brand-name">Colosseum</span>
          </Link>
          <div className="welcome-nav-links">
            <a href="#how">How it works</a>
            <a href="#features">Features</a>
            <a href="#privacy">Privacy</a>
            <a href="#faq">FAQ</a>
          </div>
          <div className="welcome-nav-actions">
            <Link className="welcome-nav-link" href="/login">Sign in</Link>
            <Link className="button button-primary" href="/login?mode=signup">Create account</Link>
          </div>
        </nav>
      </header>

      <section className="welcome-hero">
        <div className="welcome-copy">
          <p className="welcome-eyebrow"><Sparkles size={14} /> COLOSSEUM 2.0 — THE STUDENT WORKSPACE</p>
          <h1>Study together.<br /><span>Keep your grades yours.</span></h1>
          <p className="welcome-lede">
            Colosseum brings your classes, documents, study groups, flashcards, and academic record
            into one calm workspace — with Eddy, an approval-gated agent that helps you prepare for
            exams, offline study that syncs between devices, and grades that stay yours alone.
          </p>
          <div className="welcome-actions">
            <Link className="welcome-primary" href="/login?mode=signup">
              Get started free <ArrowRight size={16} />
            </Link>
            <a className="welcome-secondary" href="#how">See how it works</a>
          </div>
          <ul className="welcome-proof">
            <li><Check size={14} /> Free to use</li>
            <li><Check size={14} /> No API key needed</li>
            <li><Check size={14} /> Eddy acts only with your approval</li>
            <li><Check size={14} /> Works offline, syncs everywhere</li>
            <li className="welcome-kbd-hint">Press <kbd>Ctrl</kbd><kbd>K</kbd> to jump between pages once you are signed in</li>
          </ul>
        </div>
        <ProductPreview />
      </section>

      <section className="welcome-sources" aria-label="Free learning material sources">
        <span>Free, openly licensed material linked from</span>
        <strong>OpenStax</strong><strong>LibreTexts</strong><strong>MIT OpenCourseWare</strong><strong>Open Textbook Library</strong>
      </section>
      <p className="welcome-sources-note">
        Those providers are not affiliated with Colosseum and do not endorse it; their material
        stays under their own licences.
      </p>

      <section className="welcome-section" id="how">
        <div className="welcome-section-intro">
          <p className="welcome-eyebrow">How it works</p>
          <h2>From textbook to practice</h2>
          <p>Three steps between lectures.</p>
        </div>
        <ol className="welcome-steps">
          {steps.map((step, index) => (
            <li key={step.title}>
              <span className="welcome-step-number">{index + 1}</span>
              <h3>{step.title}</h3>
              <p>{step.copy}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="welcome-section" id="features">
        <div className="welcome-section-intro">
          <p className="welcome-eyebrow">Features</p>
          <h2>Everything between lectures</h2>
          <p>An exam agent, photo questions, textbook chapters and offline study — one workspace instead of a group chat, a notes app, a GPA calculator, and a flashcard tool.</p>
        </div>
        <div className="welcome-bento">
          {features.map(({ icon: Icon, title, copy, span }) => (
            <article className={`welcome-feature ${span ? `is-${span}` : ""}`} key={title}>
              <span className="welcome-feature-icon"><Icon size={18} /></span>
              <h3>{title}</h3>
              <p>{copy}</p>
              <div className="welcome-vignette" aria-hidden="true"><span /><span /><span /></div>
            </article>
          ))}
        </div>
      </section>

      <section className="welcome-privacy-band" id="privacy">
        <div className="welcome-privacy-inner">
          <div>
            <p className="welcome-eyebrow is-light"><ShieldCheck size={14} /> Privacy first</p>
            <h2>Shared rooms. Private record.</h2>
            <p>
              Most study apps make you choose between collaboration and privacy. Colosseum separates
              them at the database level: classmates see the room, never your grades, transcript,
              or academic history.
            </p>
            <Link className="welcome-primary is-light" href="/privacy">
              Read how your data is handled <ArrowRight size={15} />
            </Link>
          </div>
          <ul className="welcome-privacy-list">
            <li><Check size={15} /> Row-level security on every private record</li>
            <li><Check size={15} /> Invite codes hashed, expiring, and revocable</li>
            <li><Check size={15} /> Two-step verification available</li>
            <li><Check size={15} /> Browser data scoped to your account</li>
          </ul>
        </div>
      </section>

      <section className="welcome-section" id="faq">
        <div className="welcome-section-intro">
          <p className="welcome-eyebrow">FAQ</p>
          <h2>Questions, answered</h2>
        </div>
        <div className="welcome-faq">
          {faqs.map((faq) => (
            <details key={faq.q}>
              <summary>{faq.q}</summary>
              <p>{faq.a}</p>
            </details>
          ))}
        </div>
      </section>

      <section className="welcome-cta">
        <h2>Your arena for the semester.</h2>
        <p>Create your free account and bring your first chapter.</p>
        <Link className="welcome-primary is-light" href="/login?mode=signup">
          Get started free <ArrowRight size={16} />
        </Link>
      </section>

      <footer className="welcome-footer">
        <span>Colosseum — study together, keep your grades yours.</span>
        <div>
          <Link href="/help">Help</Link>
          <Link href="/terms">Terms</Link>
          <Link href="/privacy">Privacy policy</Link>
          <a href={`mailto:${CONTACT_EMAIL}`}>Contact</a>
          <Link href="/login">Sign in</Link>
          <Link href="/login?mode=signup">Create account</Link>
        </div>
      </footer>
    </main>
  );
}
