"use client";

import { FormEvent, useRef, useState } from "react";
import { ArrowUp, RotateCcw, Sparkles } from "lucide-react";
import { RichText } from "@/components/rich-text";
import { ProgrammeSelect, useProgramme } from "@/components/programme-select";

type Message = { role: "user" | "model"; content: string };

const starters = ["Explain a difficult idea", "Help me make a study plan", "Quiz me on a topic"];

export function StudyAssistant() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const endRef = useRef<HTMLDivElement>(null);
  const [programme] = useProgramme();

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = draft.trim();
    if (!content || loading || content.length > 3000) return;
    const next = [...messages, { role: "user" as const, content }].slice(-12);
    setMessages(next);
    setDraft("");
    setError("");
    setNotice("");
    setLoading(true);
    try {
      const response = await fetch("/api/assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: next, programme: programme ?? undefined }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "The assistant couldn’t reply.");
      const reply: Message = { role: "model", content: result.answer };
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
            </article>
          ))}
          {loading && (
            <article className="assistant-message model">
              <span>Colosseum</span>
              <p className="thinking-dots">
                Thinking<span> · </span>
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
    <form className="assistant-composer" onSubmit={send}>
      <textarea aria-label="Your question" placeholder="Ask a question or describe what you’re studying…" rows={2} maxLength={3000} value={draft} onChange={(event) => setDraft(event.target.value)} disabled={loading}/>
      <div><span>{draft.length}/3000</span><button type="submit" aria-label="Send message" disabled={loading || !draft.trim()}><ArrowUp size={16}/></button></div>
    </form>
    <p className="assistant-privacy">Your message is sent to Google Gemini to generate a reply. Colosseum doesn’t save it as a Gemini conversation, but Google may retain API prompts for abuse monitoring; product improvement data use depends on the API project’s free or paid tier. Don’t include private grades, contact details, or other sensitive information. <a href="/privacy">Privacy details</a></p>
  </section>;
}
