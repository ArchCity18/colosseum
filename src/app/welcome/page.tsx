import Link from "next/link";
import { ArrowRight, BookOpen, ChartNoAxesCombined, ShieldCheck, UsersRound } from "lucide-react";

const pillars = [
  { icon: UsersRound, title: "Study with people", copy: "Bring a group together around a class or a hard topic." },
  { icon: BookOpen, title: "Keep learning organized", copy: "Gather courses, reading, flashcards, quizzes, and study plans." },
  { icon: ChartNoAxesCombined, title: "Understand your progress", copy: "Review your academic record and see how your next steps could affect it." },
];

export default function WelcomePage() {
  return <main className="welcome-page">
    <section className="welcome-hero">
      <div className="welcome-copy"><Link href="/welcome" className="welcome-brand"><span className="brand-mark">◈</span><span>colosseum</span></Link><span className="welcome-eyebrow">A workspace for university life</span><h1>University keeps you busy.<br/>Let’s make studying feel <em>clearer.</em></h1><p>Keep classes, study groups, practice, and academic progress together. Start with what you need today and build from there.</p><div className="welcome-actions"><Link className="welcome-primary" href="/login?mode=signup">Create your account <ArrowRight size={16}/></Link><Link className="welcome-secondary" href="/login">Already have an account? Sign in</Link></div><div className="welcome-privacy"><ShieldCheck size={15}/> Your academic record stays private to your account.</div></div>
      <aside className="welcome-systems" aria-label="What you can do in Colosseum"><div className="welcome-system-label">TWO SIDES OF YOUR STUDY LIFE</div><article><span>01</span><div><UsersRound size={17}/><h2>Learn together</h2><p>Organize study groups, course materials, flashcards, quizzes, and study tasks.</p></div></article><article><span>02</span><div><ChartNoAxesCombined size={17}/><h2>Understand your progress</h2><p>Review results you enter, explore GPA scenarios, and decide what to focus on next.</p></div></article><small>Academic entries are yours to manage; they aren’t verified by your school.</small></aside>
    </section>
    <section className="welcome-pas"><div className="welcome-pas-copy"><span className="welcome-eyebrow">A MORE USEFUL WAY TO STUDY</span><h2>Less searching for things.<br/>More time to work through them.</h2></div><div className="welcome-pas-story"><p>Notes in one place, deadlines in another, and grades that are hard to put in context. It can take too much effort just to work out what to do next.</p><p>Colosseum brings your learning tools and academic picture into one workspace, so you can find your materials, practice what you’re learning, and choose a manageable next step.</p></div></section>
    <section className="welcome-pillars"><div className="welcome-section-intro"><span className="welcome-eyebrow">MADE FOR THE WORK BETWEEN CLASSES</span><h2>A place for the work you do every week.</h2><p>Keep the useful parts of your study routine close at hand.</p></div><div className="welcome-pillar-grid">{pillars.map(({icon:Icon,title,copy},index)=><article className="welcome-pillar" key={title}><span className="welcome-pillar-icon"><Icon size={18}/></span><small>0{index+1}</small><h3>{title}</h3><p>{copy}</p></article>)}</div></section>
    <footer className="welcome-footer"><span className="welcome-footer-brand">colosseum</span><span>Learn together. Make informed decisions.</span><Link href="/login?mode=signup">Get started <ArrowRight size={13}/></Link></footer>
  </main>;
}
