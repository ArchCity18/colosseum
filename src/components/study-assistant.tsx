"use client";

import { FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import { ArrowUp, Check, Copy, RotateCcw, Scale, Sparkles } from "lucide-react";
import { RichText } from "@/components/rich-text";
import { ProgrammeSelect, useProgramme } from "@/components/programme-select";
import { CouncilPanel } from "@/components/council-panel";
import { markdownToPlainText } from "@/lib/markdown-text";
import type { CouncilInfo } from "@/lib/council";

export type AssistantMessage = { role: "user" | "model"; content: string; council?: CouncilInfo };

const starters = [
  "Explain triggers in DBMS",
  "Quiz me on a topic I choose",
  "Help me make a study plan",
  "Walk me through a past-paper question",
];

function CopyAnswerButton({ content }: { content: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(markdownToPlainText(content));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }
  return (
    <button type="button" className="assistant-copy" onClick={copy} aria-label="Copy this answer">
      {copied ? <Check size={13} /> : <Copy size={13} />}
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

export function StudyAssistant({ initialMessages = [] }: { initialMessages?: AssistantMessage[] }) {
  const [messages, setMessages] = useState<AssistantMessage[]>(initialMessages);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [programme] = useProgramme();
  const [councilOn, setCouncilOn] = useState(false);
  const [loadingSeconds, setLoadingSeconds] = useState(0);

  useEffect(() => {
    if (!loading) return;
    const started = Date.now();
    const timer = window.setInterval(() => setLoadingSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [loading]);

  // Keep the newest turn in view as the conversation grows.
  useEffect(() => {
    if (messages.length === 0 && !loading) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    endRef.current?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "nearest" });
  }, [messages, loading]);

  // Composer grows with the draft, up to a cap.
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  }, [draft]);

  const councilStage = loadingSeconds < 8 ? 0 : loadingSeconds < 25 ? 1 : 2;
  const loadingLabel = !councilOn
    ? "Thinking"
    : ["Asking the models", "Comparing their answers", "Still comparing — the council takes a little longer"][councilStage];

  async function send(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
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
      const reply: AssistantMessage = { role: "model", content: result.answer, council: result.council };
      setMessages((current) => [...current, reply].slice(-12));
    } catch (cause) {
      setMessages((current) => current.filter((item, index) => index !== current.length - 1 || item.role !== "user"));
      setDraft(content);
      setError(cause instanceof Error ? cause.message : "The assistant couldn’t reply. Please try again.");
    } finally {
      setLoading(false);
      inputRef.current?.focus();
    }
  }

  function onComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  }

  return (
    <section className="study-assistant" aria-label="Study assistant">
      <div className="assistant-chat-header">
        <div className="assistant-avatar"><Sparkles size={16} /></div>
        <div>
          <strong>Study assistant</strong>
          <span>{councilOn ? "AI Council on — models argue, you get the verdict" : "Ask anything about your courses"}</span>
        </div>
        {messages.length > 0 && (
          <button
            className="chat-clear"
            type="button"
            onClick={() => { setMessages([]); setError(""); setNotice("This conversation was cleared from this device."); }}
          >
            <RotateCcw size={13} /> New chat
          </button>
        )}
      </div>

      <div className="assistant-chat-body" aria-live="polite">
        {messages.length === 0 && !loading ? (
          <div className="assistant-welcome">
            <div className="assistant-welcome-mark" aria-hidden="true"><Sparkles size={22} /></div>
            <h2>What are you working on?</h2>
            <p>Ask about a topic, work through a concept step by step, or outline a study session.</p>
            <div className="assistant-starters">
              {starters.map((starter) => (
                <button
                  type="button"
                  key={starter}
                  onClick={() => { setDraft(starter); inputRef.current?.focus(); }}
                >
                  {starter}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="assistant-messages">
            {messages.map((message, index) =>
              message.role === "user" ? (
                <article className="assistant-message user" key={`${index}-user`}>
                  <p>{message.content}</p>
                </article>
              ) : (
                <article className="assistant-message model" key={`${index}-model`}>
                  <div className="assistant-message-head">
                    <span className="assistant-message-mark" aria-hidden="true"><Sparkles size={12} /></span>
                    <span className="assistant-message-name">Colosseum</span>
                    <CopyAnswerButton content={message.content} />
                  </div>
                  <RichText text={message.content} className="assistant-rich-text" />
                  {message.council && <CouncilPanel council={message.council} />}
                </article>
              )
            )}
            {loading && (
              <article className="assistant-message model assistant-loading" aria-label={loadingLabel}>
                <div className="assistant-message-head">
                  <span className="assistant-message-mark" aria-hidden="true"><Sparkles size={12} /></span>
                  <span className="assistant-message-name">Colosseum</span>
                </div>
                <p className="assistant-status">
                  <span className="assistant-status-dot" aria-hidden="true" />
                  {loadingLabel}
                  {councilOn && (
                    <span className="assistant-stage-dots" aria-hidden="true">
                      {[0, 1, 2].map((stage) => (
                        <i key={stage} className={stage <= councilStage ? "on" : ""} />
                      ))}
                    </span>
                  )}
                </p>
              </article>
            )}
            <div ref={endRef} />
          </div>
        )}
      </div>

      <div className="assistant-controls">
        <ProgrammeSelect compact showWhenSet={false} />
        {error && <p className="assistant-error" role="alert">{error}</p>}
        {notice && <p className="assistant-notice" role="status">{notice}</p>}
        <form className="assistant-composer" onSubmit={send}>
          <textarea
            ref={inputRef}
            aria-label="Your question"
            placeholder="Ask a question or describe what you’re studying…"
            rows={1}
            maxLength={3000}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onComposerKeyDown}
            disabled={loading}
          />
          <div className="assistant-composer-row">
            <button
              type="button"
              className={councilOn ? "council-chip active" : "council-chip"}
              aria-pressed={councilOn}
              aria-label={councilOn ? "AI Council on, uses 3 credits. Turn off" : "AI Council off, uses 1 credit. Turn on"}
              onClick={() => setCouncilOn((value) => !value)}
              disabled={loading}
            >
              <Scale size={13} /> AI Council
              <span className="council-chip-cost">{councilOn ? "3 credits" : "1 credit"}</span>
            </button>
            <span className="assistant-composer-hint">
              {draft.length > 2400 ? `${draft.length}/3000` : "Enter to send · Shift+Enter for a new line"}
            </span>
            <button
              type="submit"
              className="assistant-send"
              aria-label="Send message"
              disabled={loading || !draft.trim()}
            >
              <ArrowUp size={16} />
            </button>
          </div>
        </form>
        <p className="assistant-privacy">
          Your message is sent to Google Gemini to generate a reply
          {councilOn ? ", and with AI Council on, also to Groq-hosted models (GPT-OSS, and Qwen as tiebreaker) so they can be compared" : ""}.
          Colosseum doesn’t save it as a Gemini conversation, but Google may retain API prompts for abuse monitoring; product
          improvement data use depends on the API project’s free or paid tier. Don’t include private grades, contact details, or
          other sensitive information. <a href="/privacy">Privacy details</a>
        </p>
      </div>
    </section>
  );
}
