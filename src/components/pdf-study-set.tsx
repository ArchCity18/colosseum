"use client";

import { FormEvent, useState } from "react";
import { Check, FileText, Layers3, LoaderCircle, Sparkles } from "lucide-react";
import type { LocalDeck, LocalQuiz } from "@/lib/local-workspace";

type GeneratedSet = {
  title: string;
  flashcards: { front: string; back: string }[];
  quiz: { title: string; questions: { prompt: string; options: string[]; answer: number }[] };
};

export function PdfStudySet({ courses, onSave }: { courses: string[]; onSave: (deck: LocalDeck, quiz: LocalQuiz) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [course, setCourse] = useState("");
  const [generated, setGenerated] = useState<GeneratedSet | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || loading) return;
    setError("");
    setGenerated(null);
    setLoading(true);
    try {
      const body = new FormData();
      body.append("file", file);
      const response = await fetch("/api/study-set", { method: "POST", body });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "The study set couldn’t be created.");
      setGenerated(result as GeneratedSet);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The study set couldn’t be created. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  function save() {
    if (!generated) return;
    const createdAt = new Date().toISOString();
    const deck: LocalDeck = {
      id: crypto.randomUUID(),
      title: generated.title,
      course,
      cards: generated.flashcards.map((card) => ({ id: crypto.randomUUID(), ...card })),
      createdAt,
    };
    const quiz: LocalQuiz = {
      id: crypto.randomUUID(),
      title: generated.quiz.title,
      course,
      questions: generated.quiz.questions,
      createdAt,
    };
    onSave(deck, quiz);
  }

  function editCard(index: number, field: "front" | "back", value: string) {
    setGenerated((current) => current ? { ...current, flashcards: current.flashcards.map((card, i) => i === index ? { ...card, [field]: value } : card) } : current);
  }

  function editQuestion(index: number, prompt: string) {
    setGenerated((current) => current ? { ...current, quiz: { ...current.quiz, questions: current.quiz.questions.map((question, i) => i === index ? { ...question, prompt } : question) } } : current);
  }

  function editCorrectAnswer(index: number, answer: number) {
    setGenerated((current) => current ? { ...current, quiz: { ...current.quiz, questions: current.quiz.questions.map((question, i) => i === index ? { ...question, answer } : question) } } : current);
  }

  function editOption(questionIndex: number, optionIndex: number, value: string) {
    setGenerated((current) => current ? { ...current, quiz: { ...current.quiz, questions: current.quiz.questions.map((question, i) => i === questionIndex ? { ...question, options: question.options.map((option, j) => j === optionIndex ? value : option) } : question) } } : current);
  }

  return <div className="pdf-study-flow">
    {!generated ? <form className="workflow-form" onSubmit={generate}>
      <div className="pdf-upload-note"><FileText size={17}/><span>Choose a chapter PDF and Colosseum will draft a flashcard deck and a short practice quiz from it.</span></div>
      <label className="pdf-dropzone">
        <input type="file" accept="application/pdf,.pdf" onChange={(event) => { setError(""); setFile(event.target.files?.[0] ?? null); }}/>
        <span className="pdf-drop-icon"><FileText size={19}/></span>
        <strong>{file?.name || "Choose a PDF textbook or chapter"}</strong>
        <small>{file ? `${(file.size / (1024 * 1024)).toFixed(1)} MB · PDF` : "PDF only · up to 12 MB"}</small>
      </label>
      <label className="workflow-field"><span>Course (optional)</span><input list="pdf-course-options" value={course} onChange={(event) => setCourse(event.target.value)} placeholder="e.g. Cell biology"/><datalist id="pdf-course-options">{courses.map((name) => <option key={name} value={name}/>)}</datalist></label>
      <div className="pdf-privacy-note"><span><strong>Your file is sent to Google Gemini</strong> to create the study materials and uses your project’s Gemini API quota. Colosseum doesn’t keep a copy of the PDF. Generated cards and quiz are saved in this browser after you choose Save.</span><span>Upload material you have permission to use. Review the generated answers before relying on them.</span></div>
      {error && <p className="assistant-error" role="alert">{error}</p>}
      <button className="button button-primary pdf-generate-button" disabled={!file || loading}>{loading?<><LoaderCircle size={15} className="pdf-spinner"/>Reading the PDF and making your study set…</>:<><Sparkles size={15}/>Make flashcards and a quiz</>}</button>
    </form> : <div className="pdf-preview">
      <div className="pdf-preview-heading"><div><span className="panel-kicker">READY TO REVIEW</span><h3>{generated.title}</h3></div><button type="button" className="subtle-button" onClick={() => setGenerated(null)}>Choose another PDF</button></div>
      <div className="pdf-preview-summary"><span><Layers3 size={15}/>{generated.flashcards.length} flashcards</span><span><Check size={15}/>{generated.quiz.questions.length} quiz questions</span></div>
      <div className="pdf-preview-list"><strong>Flashcards · edit before saving</strong>{generated.flashcards.map((card, index) => <article key={index}><label>Prompt<input maxLength={300} value={card.front} onChange={(event) => editCard(index, "front", event.target.value)}/></label><label>Answer<textarea rows={2} maxLength={800} value={card.back} onChange={(event) => editCard(index, "back", event.target.value)}/></label></article>)}</div>
      <div className="pdf-preview-list"><strong>Practice quiz · edit before saving</strong>{generated.quiz.questions.map((question, index) => <article key={index}><label>Question<textarea rows={2} maxLength={500} value={question.prompt} onChange={(event) => editQuestion(index, event.target.value)}/></label><div className="pdf-options-grid">{question.options.map((option, optionIndex) => <label key={optionIndex}>Choice {String.fromCharCode(65 + optionIndex)}<input maxLength={250} value={option} onChange={(event) => editOption(index, optionIndex, event.target.value)}/></label>)}</div><label>Correct answer<select value={question.answer} onChange={(event) => editCorrectAnswer(index, Number(event.target.value))}>{question.options.map((option, optionIndex) => <option key={optionIndex} value={optionIndex}>{String.fromCharCode(65 + optionIndex)} · {option}</option>)}</select></label></article>)}</div>
      {error && <p className="assistant-error" role="alert">{error}</p>}
      <button type="button" className="button button-primary pdf-generate-button" onClick={save}><Check size={15}/>Save both to my study tools</button>
      <p className="form-footnote">These are drafts based on the PDF. Check the answers against your textbook.</p>
    </div>}
  </div>;
}
