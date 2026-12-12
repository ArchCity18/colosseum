import Link from "next/link";
import Image from "next/image";
import { ArrowRight, BookOpen, ChartNoAxesCombined, ShieldCheck, UsersRound } from "lucide-react";

const pillars = [
  {
    icon: UsersRound,
    title: "Study with classmates",
    copy: "Organize a group around a course, share files, and discuss tricky concepts in one room.",
  },
  {
    icon: BookOpen,
    title: "Keep materials together",
    copy: "Store course notes, flashcards, practice quizzes, and study tasks without switching tools.",
  },
  {
    icon: ChartNoAxesCombined,
    title: "Track your grades",
    copy: "Calculate your GPA across terms and test how future credits affect your standing.",
  },
];

export default function WelcomePage() {
  return (
    <main className="welcome-page">
      <nav className="welcome-nav">
        <Link href="/welcome" className="welcome-brand" aria-label="Colosseum home">
          <Image src="/colosseum-logo.png" width={1265} height={304} alt="" priority />
        </Link>
        <div className="welcome-nav-actions">
          <Link className="welcome-nav-link" href="/login">
            Sign in
          </Link>
          <Link className="button button-primary" href="/login?mode=signup">
            Create account
          </Link>
        </div>
      </nav>

      <section className="welcome-hero">
        <div className="welcome-copy">
          <h1>Keep your classes, study groups, and grades in one place.</h1>
          <p>
            Colosseum separates collaborative coursework from your private academic record, so you can
            work with classmates while keeping your grades to yourself.
          </p>
          <div className="welcome-actions">
            <Link className="welcome-primary" href="/login?mode=signup">
              Get started <ArrowRight size={16} />
            </Link>
            <Link className="welcome-secondary" href="/login">
              Sign in to existing account
            </Link>
          </div>
          <div className="welcome-privacy">
            <ShieldCheck size={16} />
            <span>Your academic entries are private to your account.</span>
          </div>
        </div>

        <aside className="welcome-systems" aria-label="Workspace overview">
          <article>
            <h2>
              <UsersRound size={17} /> Shared study rooms
            </h2>
            <p>
              Create a group for a course, invite classmates with a code, and exchange messages, links,
              and PDFs.
            </p>
          </article>
          <article>
            <h2>
              <ChartNoAxesCombined size={17} /> Private academic record
            </h2>
            <p>
              Log course grades, compare semester averages, and model target GPAs without sharing them.
            </p>
          </article>
          <small>Course grades are entered and managed by you; they are not pulled from your school.</small>
        </aside>
      </section>

      <section className="welcome-pillars">
        <div className="welcome-section-intro">
          <h2>Built for weekly coursework</h2>
          <p>Everything needed between lectures, without extra clutter.</p>
        </div>
        <div className="welcome-pillar-grid">
          {pillars.map(({ icon: Icon, title, copy }) => (
            <article className="welcome-pillar" key={title}>
              <span className="welcome-pillar-icon">
                <Icon size={18} />
              </span>
              <h3>{title}</h3>
              <p>{copy}</p>
            </article>
          ))}
        </div>
      </section>

      <footer className="welcome-footer">
        <span>Colosseum</span>
        <Link href="/privacy">Privacy</Link>
        <Link href="/login?mode=signup">
          Create an account <ArrowRight size={14} />
        </Link>
      </footer>
    </main>
  );
}
