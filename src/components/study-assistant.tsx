"use client";

import { FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import { ArrowUp, Check, CloudOff, Copy, PanelLeft, PanelLeftClose, Pencil, Plus, Scale, Search, Sparkles, Trash2, X } from "lucide-react";
import { OFFLINE_DISABLED_REASON } from "@/lib/offline";
import { useOnline } from "@/components/offline-provider";
import { RichText } from "@/components/rich-text";
import { ProgrammeSelect, useProgramme } from "@/components/programme-select";
import { CouncilPanel } from "@/components/council-panel";
import { markdownToPlainText } from "@/lib/markdown-text";
import { councilChipAriaLabel, councilChipLabel, type CouncilInfo } from "@/lib/council";
import {
  chatTitleFromMessages,
  chatUsesCouncil,
  deleteChat,
  filterChats,
  renameChat,
  toggleHistoryCollapsed,
  upsertChat,
  type LocalChat,
} from "@/lib/chat-history";
import { newId, readWorkspace, writeWorkspace, WORKSPACE_EVENT } from "@/lib/local-workspace";
import type { AssistantStudyMode } from "@/lib/learning";
import { CreditsIndicator, useAiCredits } from "@/components/credits-indicator";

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

export function StudyAssistant({
  initialMessages = [],
  initialChats = [],
  initialActiveChatId = null,
  initialHistoryCollapsed = false,
}: {
  initialMessages?: AssistantMessage[];
  initialChats?: LocalChat[];
  initialActiveChatId?: string | null;
  initialHistoryCollapsed?: boolean;
}) {
  const [messages, setMessages] = useState<AssistantMessage[]>(initialMessages);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [programme] = useProgramme();
  const online = useOnline();
  const [councilOn, setCouncilOn] = useState(false);
  const [studyMode, setStudyMode] = useState<AssistantStudyMode>("normal");
  const [loadingSeconds, setLoadingSeconds] = useState(0);
  const [chats, setChats] = useState<LocalChat[]>(initialChats);
  const [activeChatId, setActiveChatId] = useState<string | null>(initialActiveChatId);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyCollapsed, setHistoryCollapsed] = useState(initialHistoryCollapsed);
  const [isMobileHistory, setIsMobileHistory] = useState(false);
  const historyToggleRef = useRef<HTMLButtonElement>(null);
  const [historyQuery, setHistoryQuery] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const { state: creditsState, refresh: refreshCredits } = useAiCredits("assistant");

  // Load this account's saved conversations from this browser, and stay
  // in sync if the workspace changes (account switch, clear).
  useEffect(() => {
    if (initialChats.length > 0) return;
    const sync = () => {
      const workspace = readWorkspace();
      setChats(workspace.chats);
      setHistoryCollapsed(Boolean(workspace.assistantHistoryCollapsed));
      setStudyMode(workspace.assistantStudyMode ?? "normal");
    };
    sync();
    window.addEventListener(WORKSPACE_EVENT, sync);
    return () => window.removeEventListener(WORKSPACE_EVENT, sync);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 860px)");
    const sync = () => setIsMobileHistory(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  function persistChats(next: LocalChat[]) {
    setChats(next);
    const saved = writeWorkspace({ ...readWorkspace(), chats: next });
    if (!saved) {
      setNotice("Chat history could not be saved — this browser's storage is full. Delete old chats or textbooks to free space.");
    }
    return saved;
  }

  function setCollapsedPreference(collapsed: boolean) {
    setHistoryCollapsed(collapsed);
    writeWorkspace({ ...readWorkspace(), assistantHistoryCollapsed: collapsed });
  }

  function toggleHistory() {
    if (isMobileHistory) {
      setHistoryOpen((value) => !value);
      return;
    }
    setCollapsedPreference(toggleHistoryCollapsed(historyCollapsed));
  }

  function hideHistory() {
    if (isMobileHistory) setHistoryOpen(false);
    else setCollapsedPreference(true);
    historyToggleRef.current?.focus();
  }

  useEffect(() => {
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key === "\\") {
        event.preventDefault();
        toggleHistory();
      } else if (event.key === "Escape" && historyOpen) {
        setHistoryOpen(false);
        historyToggleRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  /** Auto-save the current conversation as messages arrive. */
  function saveConversation(nextMessages: AssistantMessage[], existingId: string | null) {
    if (nextMessages.length === 0) return existingId;
    const id = existingId ?? newId();
    const latestChats = readWorkspace().chats;
    const existing = latestChats.find((chat) => chat.id === id);
    if (nextMessages.length > 200) nextMessages = nextMessages.slice(-200);
    const now = new Date().toISOString();
    const chat: LocalChat = {
      id,
      title: existing?.title ?? chatTitleFromMessages(nextMessages),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      messages: nextMessages,
    };
    const { chats: next, pruned } = upsertChat(latestChats, chat);
    persistChats(next);
    if (pruned) setNotice("Oldest chats were removed to keep history within its storage limit (50 chats).");
    setActiveChatId(id);
    return id;
  }

  function openChat(chat: LocalChat) {
    if (loading) return;
    setMessages(chat.messages);
    setActiveChatId(chat.id);
    setError("");
    setNotice("");
    setHistoryOpen(false);
    setConfirmDeleteId(null);
  }

  function startNewChat() {
    if (loading) return;
    setMessages([]);
    setActiveChatId(null);
    setDraft("");
    setError("");
    setNotice("");
    setHistoryOpen(false);
    inputRef.current?.focus();
  }

  function removeChat(id: string) {
    if (loading) return;
    persistChats(deleteChat(chats, id));
    setConfirmDeleteId(null);
    if (id === activeChatId) {
      setMessages([]);
      setActiveChatId(null);
    }
  }

  function submitRename(id: string) {
    persistChats(renameChat(chats, id, renameDraft));
    setRenamingId(null);
  }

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
    const next = [...messages, { role: "user" as const, content }];
    setMessages(next);
    const chatId = saveConversation(next, activeChatId);
    setDraft("");
    setError("");
    setNotice("");
    setLoadingSeconds(0);
    setLoading(true);
    try {
      const response = await fetch("/api/assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: next.slice(-12).map(({ role, content }) => ({ role, content })), programme: programme ?? undefined, council: councilOn, studyMode }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "The assistant couldn’t reply.");
      const reply: AssistantMessage = { role: "model", content: result.answer, council: result.council };
      const withReply = [...next, reply];
      setMessages(withReply);
      saveConversation(withReply, chatId);
    } catch (cause) {
      setMessages(messages);
      if (chatId) {
        if (messages.length) saveConversation(messages, chatId);
        else persistChats(deleteChat(readWorkspace().chats, chatId));
      }
      setDraft(content);
      setError(cause instanceof Error ? cause.message : "The assistant couldn’t reply. Please try again.");
    } finally {
      setLoading(false);
      void refreshCredits();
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
      <div className={historyCollapsed && !isMobileHistory ? "assistant-layout history-collapsed" : "assistant-layout"}>
        {historyOpen && (
          <button
            type="button"
            className="assistant-history-backdrop"
            aria-label="Close chat history"
            onClick={() => setHistoryOpen(false)}
          />
        )}
        <aside
          id="assistant-history"
          className={historyOpen ? "assistant-history open" : "assistant-history"}
          aria-label="Chat history"
          aria-hidden={!isMobileHistory && historyCollapsed}
          inert={!isMobileHistory && historyCollapsed}
        >
          <div className="assistant-history-head">
            <span>History</span>
            <button
              type="button"
              className="assistant-history-close"
              aria-label="Hide chat history"
              title="Hide chat history (Ctrl/Cmd + \)"
              onClick={hideHistory}
            >
              <span className="assistant-history-close-desktop"><PanelLeftClose size={16} /></span>
              <span className="assistant-history-close-mobile"><X size={16} /></span>
            </button>
          </div>
          <button type="button" className="assistant-new-chat" onClick={startNewChat}>
            <Plus size={14} /> New chat
          </button>
          {chats.length > 3 && (
            <label className="assistant-history-search">
              <Search size={13} aria-hidden="true" />
              <input
                value={historyQuery}
                onChange={(event) => setHistoryQuery(event.target.value)}
                placeholder="Search chats"
                aria-label="Search chats"
              />
            </label>
          )}
          {chats.length === 0 ? (
            <p className="assistant-history-empty">
              No saved chats yet. Conversations you start are saved to your account and sync between your devices.
            </p>
          ) : (
            <ul className="assistant-history-list">
              {filterChats(chats, historyQuery).map((chat) => (
                <li key={chat.id} className={chat.id === activeChatId ? "active" : ""}>
                  {renamingId === chat.id ? (
                    <form
                      className="assistant-history-rename"
                      onSubmit={(event) => { event.preventDefault(); submitRename(chat.id); }}
                    >
                      <input
                        value={renameDraft}
                        onChange={(event) => setRenameDraft(event.target.value)}
                        aria-label="Chat title"
                        autoFocus
                      />
                      <button type="submit" aria-label="Save title"><Check size={13} /></button>
                    </form>
                  ) : (
                    <>
                      <button type="button" className="assistant-history-item" onClick={() => openChat(chat)}>
                        <span className="assistant-history-title">{chat.title}</span>
                        <span className="assistant-history-meta">
                          {new Date(chat.updatedAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })}
                          {" · "}{chat.messages.length} message{chat.messages.length === 1 ? "" : "s"}
                          {chatUsesCouncil(chat) ? " · Council" : ""}
                        </span>
                      </button>
                      <span className="assistant-history-actions">
                        <button
                          type="button"
                          aria-label={`Rename ${chat.title}`}
                          onClick={() => { setRenamingId(chat.id); setRenameDraft(chat.title); }}
                        >
                          <Pencil size={12} />
                        </button>
                        {confirmDeleteId === chat.id ? (
                          <button type="button" className="confirm" aria-label={`Confirm delete ${chat.title}`} onClick={() => removeChat(chat.id)}>
                            Delete?
                          </button>
                        ) : (
                          <button type="button" aria-label={`Delete ${chat.title}`} onClick={() => setConfirmDeleteId(chat.id)}>
                            <Trash2 size={12} />
                          </button>
                        )}
                      </span>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          <p className="assistant-history-note">
            History syncs to your account (up to 50 chats), so it follows you between devices.
          </p>
        </aside>

        <div className="assistant-main">
      <div className="assistant-chat-header">
        <button
          ref={historyToggleRef}
          type="button"
          className="assistant-history-toggle"
          aria-controls="assistant-history"
          aria-expanded={isMobileHistory ? historyOpen : !historyCollapsed}
          aria-label={isMobileHistory
            ? historyOpen ? "Hide chat history" : "Show chat history"
            : historyCollapsed ? "Show chat history" : "Hide chat history"}
          title="Toggle chat history (Ctrl/Cmd + \)"
          onClick={toggleHistory}
        >
          <PanelLeft size={16} aria-hidden="true" />
          <span>History</span>
          {chats.length > 0 && <span className="assistant-history-count" aria-label={`${chats.length} saved chats`}>{chats.length}</span>}
        </button>
        <span className="assistant-chat-title">
          <Sparkles size={14} aria-hidden="true" /> Study assistant
          {councilOn && <span className="assistant-chat-mode">AI Council on</span>}
        </span>
        <button className="chat-clear" type="button" onClick={startNewChat}>
          <Plus size={13} /> New chat
        </button>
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
        {!online && <p className="offline-note" role="status"><CloudOff size={15}/><span><strong>The assistant and AI Council need a connection.</strong> Your chat history on this device is still readable; sending resumes when you&rsquo;re back online.</span></p>}
        {error && <p className="assistant-error" role="alert">{error}</p>}
        {notice && <p className="assistant-notice" role="status">{notice}</p>}
        <form className="assistant-composer" onSubmit={send}>
          <textarea
            ref={inputRef}
            aria-label="Your question"
            placeholder={online ? "Ask a question or describe what you’re studying…" : "Offline — sending needs a connection"}
            rows={1}
            maxLength={3000}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onComposerKeyDown}
            disabled={loading || !online}
          />
          <div className="assistant-composer-row">
            <button
              type="button"
              className={councilOn ? "council-chip active" : "council-chip"}
              aria-pressed={councilOn}
              aria-label={councilChipAriaLabel(councilOn)}
              onClick={() => setCouncilOn((value) => !value)}
              disabled={loading || !online}
              title={!online ? OFFLINE_DISABLED_REASON : councilChipAriaLabel(councilOn)}
            >
              <Scale size={13} /> {councilChipLabel(councilOn)}
            </button>
            {(["try-first", "explain-back"] as const).map((mode) => (
              <button key={mode} type="button" aria-pressed={studyMode === mode}
                className={studyMode === mode ? "council-chip active" : "council-chip"}
                title={mode === "try-first" ? "Write your attempt first; Colosseum compares it with the correct answer" : "Explain a concept in your own words; Colosseum grades the explanation"}
                onClick={() => { const nextMode = studyMode === mode ? "normal" : mode; setStudyMode(nextMode); writeWorkspace({ ...readWorkspace(), assistantStudyMode: nextMode }); }}>
                {mode === "try-first" ? "Try first" : "Explain it back"}
              </button>
            ))}
            <span className="assistant-composer-hint">
              {draft.length > 2400 ? `${draft.length}/3000` : councilOn ? "Council verdict · 3 credits" : "Single answer · 1 credit"}
            </span>
            <button
              type="submit"
              className="assistant-send"
              aria-label="Send message"
              title={!online ? OFFLINE_DISABLED_REASON : undefined}
              disabled={loading || !online || !draft.trim()}
            >
              <ArrowUp size={16} />
            </button>
          </div>
        </form>
        <CreditsIndicator state={creditsState} label="assistant" />
        <p className="assistant-privacy">
          Your message is sent to Google Gemini to generate a reply
          {councilOn ? ", and with AI Council on, also to Groq-hosted models (GPT-OSS answers, Qwen judges) so they can be compared" : ""}.
          Your conversation is saved to chat history in your account and syncs between your devices. Colosseum doesn’t save it as a Gemini conversation, but Google may retain API prompts for abuse monitoring; product
          improvement data use depends on the API project’s free or paid tier. Don’t include private grades, contact details, or
          other sensitive information. <a href="/privacy">Privacy details</a>
        </p>
      </div>
        </div>
      </div>
    </section>
  );
}
