"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import { ArrowUp, RotateCcw, Scale, Sparkles } from "lucide-react";
import { RichText } from "@/components/rich-text";
import { ProgrammeSelect, useProgramme } from "@/components/programme-select";
import { CouncilPanel } from "@/components/council-panel";
import type { CouncilInfo } from "@/lib/council";

type Message = { role: "user" | "model"; content: string; council?: CouncilInfo };

const starters = ["Explain a difficult idea", "Help me make a study plan", "Quiz me on a topic"];

export function StudyAssistant() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const endRef = useRef<HTMLDivElement>(null);
  const [programme] = useProgramme();
  const [councilOn, setCouncilOn] = useState(false);
  const [loadingSeconds, setLoadingSeconds] = useState(0);

  useEffect(() => {
    if (!loading) return;
    const started = Date.now();
    const timer = window.setInterval(() => setLoadingSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [loading]);

  const loadingLabel = !councilOn
    ? "Thinking"
    : loadingSeconds < 8
      ? "Asking both models"
      : loadingSeconds < 25
        ? "Comparing answers"
        : "Still comparing — council takes longer";

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = draft.trim();
    if (!content || loading || content.length > 3000) return;
    const next = [...messages, { role: "user" as const, content }].slice(-12);
    setMessages(next);
    setDraft("");
    setError("");
    setNotice("");
    setLoadingSeconds(0);
    setLoading(true);
    try {
      const response = await fetch("/api/assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: next.map(({ role, content }) => ({ role, content })), programme: programme ?? undefined, council: councilOn }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "The assistant couldn’t reply.");
      const reply: Message = { role: "model", content: result.answer, council: result.council };
      setMessages((current) => [...current, reply].slice(-12));
      requestAnimationFrame(() => endRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }));
    } catch (cause) {
      setMessages((current) => current.filter((item, index) => index !== current.length - 1 || item.role !== "user"));
      setDraft(content);
      setError(cause instanceof Error ? cause.message : "The assistant couldn’t reply. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return <section className="study-assistant" aria-label="Study assistant">
    <div className="assistant-chat-header">
      <div className="assistant-avatar"><Sparkles size={17}/></div>
      <div><strong>Study assistant</strong><span>Ready when you are</span></div>
      {messages.length > 0 && <button className="chat-clear" type="button" onClick={() => { setMessages([]); setError(""); setNotice("This conversation was cleared from this device."); }}><RotateCcw size={14}/> New chat</button>}
    </div>
    <div className="assistant-chat-body" aria-live="polite">
      {messages.length === 0 ? (
        <div className="assistant-welcome">
          <h2>What are you working on?</h2>
          <p>Ask about a topic, work through a concept step by step, or outline a study session.</p>
          <div className="assistant-starters">
            {starters.map((starter) => (
              <button type="button" key={starter} onClick={() => setDraft(starter)}>
                {starter}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="assistant-messages">
          {messages.map((message, index) => (
            <article className={`assistant-message ${message.role}`} key={`${index}-${message.role}`}>
              <span>{message.role === "user" ? "You" : "Colosseum"}</span>
              {message.role === "model" ? <RichText text={message.content} className="assistant-rich-text" /> : <p>{message.content}</p>}
              {message.council && <CouncilPanel council={message.council} />}
            </article>
          ))}
          {loading && (
            <article className="assistant-message model">
              <span>Colosseum</span>
              <p className="thinking-dots">
                {loadingLabel}<span> · </span>
                <span>· </span>
                <span>·</span>
              </p>
            </article>
          )}
          <div ref={endRef} />
        </div>
      )}
    </div>
    <ProgrammeSelect compact showWhenSet={false} />
    {error && <p className="assistant-error" role="alert">{error}</p>}
    {notice && <p className="assistant-notice" role="status">{notice}</p>}
    <div className="council-toggle-row">
      <button
        type="button"
        className={councilOn ? "council-chip active" : "council-chip"}
        aria-pressed={councilOn}
        onClick={() => setCouncilOn((value) => !value)}
        disabled={loading}
      >
        <Scale size={14} /> AI Council
      </button>
      <span>{councilOn ? "Two models answer, a judge compares — uses 3 assistant credits and takes longer." : "Off: one model, 1 credit. On: models argue, you see the verdict — 3 credits."}</span>
    </div>
    <form className="assistant-composer" onSubmit={send}>
      <textarea aria-label="Your question" placeholder="Ask a question or describe what you’re studying…" rows={2} maxLength={3000} value={draft} onChange={(event) => setDraft(event.target.value)} disabled={loading}/>
      <div><span>{draft.length}/3000</span><button type="submit" aria-label="Send message" disabled={loading || !draft.trim()}><ArrowUp size={16}/></button></div>
    </form>
    <p className="assistant-privacy">Your message is sent to Google Gemini to generate a reply{councilOn ? ", and with AI Council on, also to Groq-hosted models (GPT-OSS, and Qwen as tiebreaker) so they can be compared" : ""}. Colosseum doesn’t save it as a Gemini conversation, but Google may retain API prompts for abuse monitoring; product improvement data use depends on the API project’s free or paid tier. Don’t include private grades, contact details, or other sensitive information. <a href="/privacy">Privacy details</a></p>
  </section>;
}
