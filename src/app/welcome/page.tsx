import Link from "next/link";
import { ArrowRight, BookOpen, ChartNoAxesCombined, Layers3, ShieldCheck, UsersRound } from "lucide-react";

const pillars = [
  { icon: UsersRound, title: "Study with people", copy: "Bring a group together around a class or a hard topic." },
  { icon: BookOpen, title: "Keep learning organized", copy: "Gather courses, reading, flashcards, quizzes, and study plans." },
  { icon: ChartNoAxesCombined, title: "Understand your progress", copy: "Review your academic record and see how your next steps could affect it." },
];

export default function WelcomePage() {
  return <main className="welcome-page">
    <header className="welcome-nav"><Link href="/welcome" className="welcome-brand"><span className="brand-mark">◈</span><span>colosseum</span></Link><Link className="welcome-nav-signin" href="/login">Sign in <ArrowRight size={15}/></Link></header>
    <section className="welcome-hero">
      <div className="welcome-copy"><span className="welcome-eyebrow"><span/> A calmer way to stay on top of university</span><h1>Make room for<br/><em>better learning.</em></h1><p>Colosseum gives your study life a home: work through classes with others, keep materials close, and make sense of your academic progress.</p><div className="welcome-actions"><Link className="welcome-primary" href="/login?mode=signup">Create your account <ArrowRight size={16}/></Link><Link className="welcome-secondary" href="/login">I already have an account</Link></div><div className="welcome-privacy"><ShieldCheck size={15}/> Your academic record stays private to your account.</div></div>
      <div className="welcome-visual" aria-label="A preview of a study workspace">
        <div className="welcome-orbit orbit-one"/><div className="welcome-orbit orbit-two"/>
        <div className="welcome-preview"><div className="preview-top"><span className="preview-mark">◈</span><span>MY WORKSPACE</span><i/></div><div className="preview-greeting"><small>MONDAY · WEEK 04</small><strong>A little progress<br/>adds up.</strong><span>Your study space, in one place.</span></div><div className="preview-tiles"><div><UsersRound size={16}/><span>Study group</span><strong>Biology review</strong></div><div><Layers3 size={16}/><span>Practice</span><strong>12 cards due</strong></div></div><div className="preview-progress"><div><span>Academic progress</span><small>VIEW RECORD <ArrowRight size={11}/></small></div><div className="preview-progress-line"><i/></div><small>Keep your next step in sight</small></div></div>
        <div className="welcome-note"><span><BookOpen size={15}/></span><div><strong>Learn at your own pace</strong><small>Build a routine that works for you.</small></div></div>
      </div>
    </section>
    <section className="welcome-pillars"><div className="welcome-section-intro"><span className="welcome-eyebrow">ONE CONNECTED STUDENT SPACE</span><h2>Everything you need to keep moving.</h2><p>Bring your everyday learning and academic insight into one thoughtful workspace.</p></div><div className="welcome-pillar-grid">{pillars.map(({icon:Icon,title,copy},index)=><article className="welcome-pillar" key={title}><span className="welcome-pillar-icon"><Icon size={18}/></span><small>0{index+1}</small><h3>{title}</h3><p>{copy}</p></article>)}</div></section>
    <footer className="welcome-footer"><Link href="/welcome" className="welcome-brand"><span className="brand-mark">◈</span><span>colosseum</span></Link><span>Learn together. Make informed decisions.</span><Link href="/login">Get started <ArrowRight size={13}/></Link></footer>
  </main>;
}
