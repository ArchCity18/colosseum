"use client";

import {
  ArrowRight,
  BookOpen,
  Camera,
  Check,
  CloudOff,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Layers3,
  LayoutDashboard,
  Monitor,
  Presentation,
  RefreshCw,
  Scale,
  Smartphone,
  CalendarDays,
  ChartNoAxesCombined,
  Settings2,
  UsersRound,
  Sparkles,
  UploadCloud,
} from "lucide-react";
import { EddyOrb } from "@/components/eddy-orb";

/**
 * In-card visual preview for each Eddy tour step. Archilles' live
 * feedback: saying "flashcards" without showing flashcards does not
 * teach navigation. Each scene is a mini-mock built from the app's
 * own tokens and component shapes (never stock imagery), purely
 * decorative for assistive tech — the step title/body carry the
 * meaning, so the whole scene is aria-hidden.
 */
export function EddyGuideVisual({ stepId }: { stepId: string }) {
  return (
    <div className="eddy-guide-visual" data-visual={stepId} aria-hidden="true">
      {scene(stepId)}
    </div>
  );
}

function scene(stepId: string) {
  switch (stepId) {
    case "welcome":
      return (
        <div className="gv-window">
          <div className="gv-window-bar"><span /><span /><span /><em>Colosseum</em></div>
          <div className="gv-window-body">
            <div className="gv-side">
              <span className="is-active"><LayoutDashboard size={13} /> Overview</span>
              <span><Layers3 size={13} /> Flashcards</span>
              <span><BookOpen size={13} /> Quizzes</span>
              <span><FolderOpen size={13} /> Courses</span>
            </div>
            <div className="gv-main gv-welcome-main">
              <EddyOrb size={58} />
              <strong>Hello, this is Eddy</strong>
              <small>Your study agent, showing you around</small>
              <div className="gv-chip-row"><span>Decks</span><span>Quizzes</span><span>Chapters</span></div>
            </div>
          </div>
        </div>
      );
    case "overview":
      return (
        <div className="gv-tiles">
          <div className="gv-tile is-hero"><small>Due today</small><strong>24 cards</strong><span className="gv-bar"><i style={{ width: "68%" }} /></span><em>Keep the streak alive</em></div>
          <div className="gv-tile"><small>Flashcard decks</small><strong>6</strong><em>Biology · DBMS · Maths</em></div>
          <div className="gv-tile"><small>Quizzes</small><strong>4</strong><em>Last score 82%</em></div>
          <div className="gv-tile"><small>Study plan</small><strong>3 tasks</strong><em>Next: revise Chapter 5</em></div>
        </div>
      );
    case "upload":
      return (
        <div className="gv-upload">
          <div className="gv-dropzone">
            <UploadCloud size={30} />
            <strong>Drop your material here</strong>
            <div className="gv-chip-row">
              <span><FileText size={13} /> PDF</span>
              <span><Presentation size={13} /> PPTX</span>
              <span><FileSpreadsheet size={13} /> XLSX</span>
              <span><Camera size={13} /> Photo → assistant</span>
            </div>
          </div>
          <ArrowRight className="gv-flow-arrow" size={22} />
          <div className="gv-outputs">
            <span><Layers3 size={14} /> Flashcards</span>
            <span><BookOpen size={14} /> Quiz</span>
            <span><FileText size={14} /> Textbook chapter</span>
          </div>
        </div>
      );
    case "flashcards":
      return (
        <div className="gv-flashcards">
          <div className="gv-flip">
            <div className="gv-flip-inner">
              <div className="gv-card-face gv-card-front">
                <small>QUESTION · CARD 7 OF 24</small>
                <strong>What does a database trigger do?</strong>
                <em>Recall first, then flip</em>
              </div>
              <div className="gv-card-face gv-card-back">
                <small>ANSWER</small>
                <strong>Runs automatically when data changes</strong>
                <em>INSERT, UPDATE or DELETE can fire it</em>
              </div>
            </div>
          </div>
          <div className="gv-ratings">
            <span>Again</span><span>Hard</span><span className="is-picked">Good</span><span>Easy</span>
          </div>
        </div>
      );
    case "quizzes":
      return (
        <div className="gv-quiz">
          <div className="gv-quiz-head"><span>QUESTION 3 OF 15</span><em>2 marks</em></div>
          <strong>Which normal form removes partial dependency?</strong>
          <div className="gv-options">
            <span><b>A</b> First normal form</span>
            <span className="is-correct"><b>B</b> Second normal form <Check size={15} /></span>
            <span><b>C</b> Boyce–Codd normal form</span>
            <span><b>D</b> Fourth normal form</span>
          </div>
          <div className="gv-confidence"><small>Confidence</small><span className="gv-bar"><i style={{ width: "80%" }} /></span><em>Sure — and correct</em></div>
        </div>
      );
    case "assistant":
      return (
        <div className="gv-council">
          <div className="gv-user-bubble">Explain triggers in DBMS</div>
          <div className="gv-model-row">
            <div className="gv-model"><small><Sparkles size={12} /> Gemini</small><span className="gv-lines"><i /><i /><i className="is-short" /></span></div>
            <div className="gv-model"><small><Sparkles size={12} /> GPT-OSS</small><span className="gv-lines"><i /><i className="is-short" /><i /></span></div>
          </div>
          <div className="gv-judge"><Scale size={16} /><span><strong>Qwen judges</strong><small>Stronger answer, with reasons</small></span><em>3 credits</em></div>
        </div>
      );
    case "courses":
      return (
        <div className="gv-shelves">
          {[
            ["Database Systems", "12 documents · 3 decks · 2 quizzes"],
            ["Information Security", "8 documents · 2 chapters"],
            ["Discrete Mathematics", "5 documents · 1 deck"],
          ].map(([name, meta]) => (
            <div className="gv-shelf" key={name}>
              <span className="gv-spines"><i /><i /><i /></span>
              <span className="gv-shelf-copy"><strong>{name}</strong><small>{meta}</small></span>
              <FolderOpen size={17} />
            </div>
          ))}
        </div>
      );
    case "offline-sync":
      return (
        <div className="gv-sync">
          <div className="gv-phone">
            <span className="gv-phone-notch" />
            <Layers3 size={20} />
            <strong>24 cards</strong>
            <small><CloudOff size={12} /> Studying offline</small>
          </div>
          <div className="gv-sync-flow">
            <RefreshCw size={20} className="gv-spin-slow" />
            <span className="gv-sync-pill"><Check size={13} /> Synced</span>
          </div>
          <div className="gv-laptop">
            <Monitor size={26} />
            <strong>Same deck</strong>
            <small>On your PC, up to date</small>
          </div>
          <Smartphone className="gv-sync-phone-icon" size={18} />
        </div>
      );
    case "credits":
      return (
        <div className="gv-credits">
          {[
            ["Assistant", "40", "86%"],
            ["Documents", "12", "58%"],
            ["Transcripts", "8", "35%"],
          ].map(([label, total, width]) => (
            <div className="gv-credit" key={label}>
              <span><strong>{label}</strong><small>{total} credits / hour</small></span>
              <span className="gv-bar"><i style={{ width }} /></span>
            </div>
          ))}
          <p>Balances in assistant and document tools. Eddy shows exact cost first.</p>
        </div>
      );
    case "ask-eddy":
      return (
        <div className="gv-ask">
          <div className="gv-topbar">
            <span className="gv-logo">Colosseum</span>
            <span className="gv-search">Search…</span>
            <span className="gv-ask-button"><EddyOrb size={24} /> Ask Eddy</span>
          </div>
          <div className="gv-plan">
            <EddyOrb size={38} state="thinking" />
            <span><strong>Revision plan ready</strong><small>3 steps · exact cost shown · you approve first</small></span>
            <span className="gv-approve">Approve</span>
          </div>
        </div>
      );
    case "academic":
      return (
        <div className="gv-academic">
          <div className="gv-gpa-row">
            <div className="gv-gpa is-hero"><small>Example · Estimated CGPA</small><strong>3.42</strong><em>/ 4.0 · 64 credits</em></div>
            <div className="gv-gpa"><small>Latest term</small><strong>3.61</strong><em>Level 300 · Sem 1</em></div>
            <div className="gv-gpa"><small>FGPA 1:1:2:2</small><strong>3.55</strong><em>Weighted levels</em></div>
          </div>
          <div className="gv-result-rows">
            <span><strong>Database Systems</strong><em>3 credits</em><b>A</b></span>
            <span><strong>Discrete Mathematics</strong><em>3 credits</em><b>B+</b></span>
            <span className="gv-add-row"><ChartNoAxesCombined size={14} /> Add result — course, credits, grade</span>
          </div>
        </div>
      );
    case "planner":
      return (
        <div className="gv-planner">
          <span className="gv-task is-done"><b><Check size={13} /></b><span><strong>Revise DBMS Chapter 5</strong><small>Database Systems · Today</small></span></span>
          <span className="gv-task"><b /><span><strong>40 flashcards due</strong><small>Information Security · Tomorrow</small></span></span>
          <span className="gv-task"><b /><span><strong>Past-paper quiz</strong><small>Discrete Mathematics · Friday</small></span></span>
          <span className="gv-add-row"><CalendarDays size={14} /> Add a study task</span>
        </div>
      );
    case "groups":
      return (
        <div className="gv-groups">
          <div className="gv-group-head"><span className="gv-monogram">DB</span><span><strong>DBMS study circle</strong><small>6 members · example invite code</small></span><UsersRound size={18} /></div>
          <div className="gv-chat">
            <span className="gv-msg">Shared the Week 4 slides here</span>
            <span className="gv-msg is-me">Quiz at 7pm tonight?</span>
            <span className="gv-msg">Yes — bring your triggers notes</span>
          </div>
        </div>
      );
    case "settings":
      return (
        <div className="gv-settings">
          <span className="gv-setting"><Settings2 size={16} /><span><strong>Programme</strong><small>BSc Information Technology</small></span></span>
          <span className="gv-setting"><RefreshCw size={16} /><span><strong>Sync health</strong><small>All sections synced</small></span><em className="gv-sync-pill"><Check size={12} /> Synced</em></span>
          <span className="gv-setting"><FileText size={16} /><span><strong>Your data</strong><small>Export JSON · delete controls</small></span></span>
        </div>
      );
    case "textbook":
      return (
        <div className="gv-textbook">
          <div className="gv-chapter">
            <small>CHAPTER · DATABASE SYSTEMS</small>
            <strong>Triggers and stored procedures</strong>
            <span className="gv-lines"><i /><i /><i className="is-short" /></span>
            <div className="gv-chip-row"><span>Objectives</span><span>Worked examples</span><span>Review questions</span></div>
          </div>
          <div className="gv-chapter-side"><BookOpen size={20} /><strong>12 sections</strong><small>From your 48-page PDF</small></div>
        </div>
      );
    default:
      return null;
  }
}
