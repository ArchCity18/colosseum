"use client";

import { FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import { ArrowUp, Bot, Camera, Check, CloudOff, Copy, ImagePlus, PanelLeft, PanelLeftClose, Pencil, Plus, Scale, Search, Sparkles, Trash2, TriangleAlert, X } from "lucide-react";
import { AgentPanel } from "@/components/agent-panel";
import { OFFLINE_DISABLED_REASON } from "@/lib/offline";
import { useOnline } from "@/components/offline-provider";
import { RichText } from "@/components/rich-text";
import { ProgrammeSelect, useProgramme } from "@/components/programme-select";
import { CouncilPanel } from "@/components/council-panel";
import { markdownToPlainText } from "@/lib/markdown-text";
import { LogicalOperationKeys, operationSignature } from "@/lib/idempotency-client";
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
import {
  confidenceWarning, PHOTO_COUNCIL_CONSENT_COPY, PHOTO_JPEG_QUALITY, PHOTO_MAX_DIMENSION,
  PHOTO_PRIVACY_COPY, scaledDimensions, THUMBNAIL_MAX_DIMENSION,
} from "@/lib/document-markdown";
import type { ChatPhotoAttachment } from "@/lib/chat-history";

export type AssistantMessage = { role: "user" | "model"; content: string; council?: CouncilInfo; attachment?: ChatPhotoAttachment };

const starters = [
  "Ask Eddy to prepare me for my exam",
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
  const [agentOn, setAgentOn] = useState(false);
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
  const [photo, setPhoto] = useState<{ base64: string; mimeType: "image/jpeg"; width: number; height: number; thumbnail: string; name: string } | null>(null);
  const [councilMarkdownConsent, setCouncilMarkdownConsent] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const operationKeys = useRef(new LogicalOperationKeys());
  const cameraInputRef = useRef<HTMLInputElement>(null);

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

  /** Compress on-device (canvas) before upload: <=1600px JPEG + 320px thumbnail for history. */
  async function attachPhoto(file: File | undefined) {
    if (!file) return;
    setError("");
    try {
      const bitmap = await createImageBitmap(file);
      const render = (maxDimension: number, quality: number) => {
        const size = scaledDimensions(bitmap.width, bitmap.height, maxDimension);
        const canvas = document.createElement("canvas");
        canvas.width = size.width;
        canvas.height = size.height;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("This browser could not prepare that photo.");
        context.drawImage(bitmap, 0, 0, size.width, size.height);
        return { dataUrl: canvas.toDataURL("image/jpeg", quality), width: size.width, height: size.height };
      };
      const full = render(PHOTO_MAX_DIMENSION, PHOTO_JPEG_QUALITY);
      const thumb = render(THUMBNAIL_MAX_DIMENSION, 0.72);
      bitmap.close();
      setPhoto({
        base64: full.dataUrl.split(",")[1] ?? "",
        mimeType: "image/jpeg",
        width: full.width,
        height: full.height,
        thumbnail: thumb.dataUrl,
        name: file.name || "Photo",
      });
      setCouncilMarkdownConsent(false);
      inputRef.current?.focus();
    } catch {
      setError("That photo could not be prepared on this device. Try a JPG or PNG photo.");
    }
  }

  async function send(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const content = draft.trim();
    if (loading || content.length > 3000) return;
    if (photo) { await sendPhoto(content); return; }
    if (!content) return;
    const next = [...messages, { role: "user" as const, content }];
    setMessages(next);
    const chatId = saveConversation(next, activeChatId);
    setDraft("");
    setError("");
    setNotice("");
    setLoadingSeconds(0);
    setLoading(true);
    const requestBody = JSON.stringify({ messages: next.slice(-12).map(({ role, content }) => ({ role, content })), programme: programme ?? undefined, council: councilOn, studyMode });
    const operation = operationSignature(["assistant", requestBody]);
    try {
      const response = await fetch("/api/assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": operationKeys.current.keyFor(operation) },
        body: requestBody,
      });
      operationKeys.current.responseReceived(operation);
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

  async function sendPhoto(question: string) {
    if (!photo || loading) return;
    if (councilOn && !councilMarkdownConsent) {
      setError("Tick the consent box so the extracted markdown text can go to the council models, or turn AI Council off.");
      return;
    }
    const asked = question || "Explain what is in this photo and help me understand it.";
    setDraft("");
    setError("");
    setNotice("");
    setLoadingSeconds(0);
    setLoading(true);
    const requestBody = JSON.stringify({
      image: { data: photo.base64, mimeType: photo.mimeType, width: photo.width, height: photo.height },
      question: asked,
      history: messages.slice(-6).map(({ role, content }) => ({ role, content: content.slice(0, 3000) })),
      programme: programme ?? undefined,
      council: councilOn,
      councilMarkdownConsent,
      studyMode,
    });
    const operation = operationSignature(["assistant-photo", requestBody]);
    try {
      const response = await fetch("/api/assistant/photo", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": operationKeys.current.keyFor(operation) },
        body: requestBody,
      });
      operationKeys.current.responseReceived(operation);
      const result = await response.json().catch(() => ({}));
      const extraction = result.extraction;
      if (extraction) {
        const userMessage: AssistantMessage = {
          role: "user",
          content: asked,
          attachment: {
            thumbnail: photo.thumbnail,
            markdown: extraction.markdown,
            kind: extraction.kind,
            confidence: extraction.confidence,
            tokenEstimate: extraction.tokenEstimate,
            sourceTokenEstimate: extraction.sourceTokenEstimate,
          },
        };
        const withUser = [...messages, userMessage];
        if (response.ok && result.answer) {
          const withReply = [...withUser, { role: "model" as const, content: result.answer, council: result.council }];
          setMessages(withReply);
          saveConversation(withReply, activeChatId);
          setPhoto(null);
          setCouncilMarkdownConsent(false);
          if (extraction.warning) setNotice(extraction.warning);
        } else {
          // Gated or answer failed: keep the markdown in history so it
          // can be corrected/reused, keep the photo for a clearer re-send.
          setMessages(withUser);
          saveConversation(withUser, activeChatId);
          setError(result.error || "The assistant couldn’t reply.");
        }
        return;
      }
      throw new Error(result.error || "The assistant couldn’t reply.");
    } catch (cause) {
      setDraft(question);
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
          {agentOn && <span className="assistant-chat-mode">Eddy on</span>}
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
            <p>Ask about a topic, work through a concept step by step, or attach a photo of notes, a page or a diagram — Colosseum turns it into markdown it can answer from.</p>
            <div className="assistant-starters">
              {starters.map((starter) => (
                <button
                  type="button"
                  key={starter}
                  onClick={() => {
                    if (starter === "Ask Eddy to prepare me for my exam") { setAgentOn(true); return; }
                    setDraft(starter); inputRef.current?.focus();
                  }}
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
                  {message.attachment && (
                    <div className="assistant-photo-attachment">
                      {/* eslint-disable-next-line @next/next/no-img-element -- local thumbnail data URL */}
                      <img src={message.attachment.thumbnail} alt="Photo you attached" />
                      <div>
                        <strong>Photo → markdown</strong>
                        <span>
                          {message.attachment.kind} · {Math.round(message.attachment.confidence * 100)}% confidence · ≈{message.attachment.tokenEstimate.toLocaleString()} tokens
                          {" "}(photo route ≈{message.attachment.sourceTokenEstimate.toLocaleString()})
                        </span>
                        {confidenceWarning(message.attachment.confidence) && (
                          <span className="assistant-photo-warning">{confidenceWarning(message.attachment.confidence)}</span>
                        )}
                        <details>
                          <summary>Markdown extracted from your photo</summary>
                          <RichText text={message.attachment.markdown} className="assistant-rich-text" />
                        </details>
                      </div>
                    </div>
                  )}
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

      {agentOn && (
        <AgentPanel online={online} programme={programme ?? null}
          onCreditsChanged={() => void refreshCredits()} />
      )}
      <div className="assistant-controls">
        <ProgrammeSelect compact showWhenSet={false} />
        {!online && <p className="offline-note" role="status"><CloudOff size={15}/><span><strong>The assistant and AI Council need a connection.</strong> Your chat history on this device is still readable; sending resumes when you&rsquo;re back online.</span></p>}
        {error && <p className="assistant-error" role="alert">{error}</p>}
        {notice && <p className="assistant-notice" role="status">{notice}</p>}
        <p className="assistant-privacy-warning" role="note">
          <TriangleAlert size={16} aria-hidden="true" />
          <span>
            <strong>Don’t type grades or sensitive personal information here.</strong>{" "}
            Typed conversation goes to Gemini and, if Gemini is unavailable, may go to Groq as a
            fallback; with AI Council on, it also goes to Groq-hosted models. Documents and attached
            photos are different: they stay Gemini-only, and photo markdown reaches Council models
            only with your ticked consent. <a href="/privacy">Privacy details</a>
          </span>
        </p>
        <form className="assistant-composer" data-guide="assistant-composer" onSubmit={send}>
          {photo && (
            <div className="assistant-photo-preview">
              {/* eslint-disable-next-line @next/next/no-img-element -- local thumbnail data URL */}
              <img src={photo.thumbnail} alt="Attached photo preview" />
              <div>
                <strong>{photo.name}</strong>
                <span>Compressed on this device to {photo.width}×{photo.height}. {PHOTO_PRIVACY_COPY}</span>
                {councilOn && (
                  <label className="assistant-photo-consent">
                    <input
                      type="checkbox"
                      checked={councilMarkdownConsent}
                      onChange={(event) => setCouncilMarkdownConsent(event.target.checked)}
                    />
                    <span>{PHOTO_COUNCIL_CONSENT_COPY}</span>
                  </label>
                )}
              </div>
              <button type="button" className="icon-button" aria-label="Remove attached photo" onClick={() => { setPhoto(null); setCouncilMarkdownConsent(false); }}>
                <X size={15} />
              </button>
            </div>
          )}
          <textarea
            ref={inputRef}
            aria-label="Your question"
            placeholder={online ? (photo ? "Ask about this photo (optional)…" : "Ask a question, or attach a photo of notes or a diagram…") : "Offline — sending needs a connection"}
            rows={1}
            maxLength={3000}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onComposerKeyDown}
            disabled={loading || !online}
          />
          <div className="assistant-composer-row">
            <input
              ref={photoInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="sr-only"
              aria-label="Attach a photo"
              onChange={(event) => { void attachPhoto(event.target.files?.[0]); event.target.value = ""; }}
            />
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="sr-only"
              aria-label="Take a photo"
              onChange={(event) => { void attachPhoto(event.target.files?.[0]); event.target.value = ""; }}
            />
            <button
              type="button"
              className="council-chip"
              disabled={loading || !online}
              title={!online ? OFFLINE_DISABLED_REASON : "Attach a photo of notes, a page or a diagram"}
              onClick={() => photoInputRef.current?.click()}
            >
              <ImagePlus size={13} /> Photo
            </button>
            <button
              type="button"
              className="council-chip"
              disabled={loading || !online}
              title={!online ? OFFLINE_DISABLED_REASON : "Take a photo with your camera"}
              onClick={() => cameraInputRef.current?.click()}
            >
              <Camera size={13} /> Camera
            </button>
            <button
              type="button"
              className={agentOn ? "council-chip active" : "council-chip"}
              aria-pressed={agentOn}
              aria-label="Toggle Eddy"
              onClick={() => setAgentOn((value) => !value)}
              title="Ask Eddy: inspects your materials, proposes a plan, acts only after your approval (2 assistant credits per run)"
            >
              <Bot size={13} /> Eddy
            </button>
            <button
              type="button"
              className={councilOn ? "council-chip active" : "council-chip"}
              aria-pressed={councilOn}
              aria-label={councilChipAriaLabel(councilOn)}
              data-guide="assistant-council"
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
              {draft.length > 2400 ? `${draft.length}/3000` : photo ? (councilOn ? "Photo + council · 3 credits" : "Photo question · 1 credit") : councilOn ? "Council verdict · 3 credits" : "Single answer · 1 credit"}
            </span>
            <button
              type="submit"
              className="assistant-send"
              aria-label="Send message"
              title={!online ? OFFLINE_DISABLED_REASON : undefined}
              disabled={loading || !online || (!draft.trim() && !photo)}
            >
              <ArrowUp size={16} />
            </button>
          </div>
        </form>
        <CreditsIndicator state={creditsState} label="assistant" />
        <p className="assistant-privacy">
          Your message is sent to Google Gemini to generate a reply; if Gemini is unavailable, the
          same typed conversation may instead be sent to Groq as a fallback
          {councilOn ? ", and with AI Council on, it is also sent to Groq-hosted models (GPT-OSS answers, Qwen judges) so they can be compared" : ""}.
          Attached photos go to Gemini once to become markdown text; the photo itself is never sent to Groq or Qwen,
          and council models only read the extracted markdown when you tick the consent box for that photo.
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
