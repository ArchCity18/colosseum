"use client";

import { useEffect, useState } from "react";
import { Bot, Check, GraduationCap, ThumbsDown, ThumbsUp, Trash2, X } from "lucide-react";
import { RichText } from "@/components/rich-text";
import {
  activeWorkspaceUserId, newId, readWorkspace, writeWorkspace, WORKSPACE_EVENT,
  type WorkspaceData,
} from "@/lib/local-workspace";
import { buildAgentSnapshot, type AgentProposal, type AgentRunResult } from "@/lib/agent";
import { AGENT_PRICING } from "@/lib/agent-knowledge";
import {
  EMPTY_AGENT_MEMORY, applyApprovedMemoryProposal, effectiveMastery, forgetAllMemory,
  forgetMemoryItem, recordFailurePattern, recordFeedback, recordGap, recordPlanAdherence,
  type AgentMemory,
} from "@/lib/agent-memory";
import type { ProgrammeSelection } from "@/lib/programme";

/**
 * Agent mode panel: named entry in the assistant, exam-prep flagship,
 * approval cards for every write/spend proposal, audit log, and the
 * "What your agent has learned" panel with consent + forget controls.
 * Honest copy throughout: no fine-tuning claim — knowledge pack +
 * tools + harness, and self-learning = your patterns, not your documents.
 */
export function AgentPanel({ online, programme, onCreditsChanged }: {
  online: boolean;
  programme: ProgrammeSelection | null;
  onCreditsChanged: () => void;
}) {
  const [workspace, setWorkspace] = useState<WorkspaceData>(() => readWorkspace());
  const [goal, setGoal] = useState("");
  const [course, setCourse] = useState("");
  const [examDate, setExamDate] = useState("");
  const [budget, setBudget] = useState(5);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<AgentRunResult | null>(null);
  const [decided, setDecided] = useState<Record<string, string>>({});
  const [showLearned, setShowLearned] = useState(false);

  useEffect(() => {
    const sync = () => setWorkspace(readWorkspace());
    sync();
    window.addEventListener(WORKSPACE_EVENT, sync);
    return () => window.removeEventListener(WORKSPACE_EVENT, sync);
  }, []);

  const memory: AgentMemory = workspace.agentMemory ?? EMPTY_AGENT_MEMORY;
  const audit = workspace.agentAudit ?? [];

  function save(next: WorkspaceData) {
    if (!writeWorkspace(next)) setError("This browser's storage is full — the change could not be saved here.");
    setWorkspace(readWorkspace());
  }
  function saveMemory(next: AgentMemory) { save({ ...readWorkspace(), agentMemory: next }); }
  function appendAudit(entries: WorkspaceData["agentAudit"]) {
    const ws = readWorkspace();
    save({ ...ws, agentAudit: [...(ws.agentAudit ?? []), ...(entries ?? [])].slice(-200) });
  }

  async function run(runGoal: string) {
    const ownerId = activeWorkspaceUserId();
    if (!ownerId) { setError("Sign in again to use Agent mode."); return; }
    if (!runGoal.trim() || running) return;
    setRunning(true); setError(""); setResult(null); setDecided({});
    try {
      const ws = readWorkspace();
      const response = await fetch("/api/agent", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goal: runGoal.trim(),
          budgetAssistantCredits: budget,
          snapshot: buildAgentSnapshot(ws, ownerId),
          // Consent off = memory is not even sent.
          memory: ws.agentMemory?.consent ? ws.agentMemory : undefined,
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || "The agent couldn't run.");
      const outcome = body as AgentRunResult;
      setResult(outcome);
      appendAudit(outcome.audit);
      const wsAfter = readWorkspace();
      if (outcome.gapTopic && wsAfter.agentMemory?.consent) {
        saveMemory(recordGap(wsAfter.agentMemory, { id: newId(), topic: outcome.gapTopic }));
      }
      if (outcome.status === "failed" && wsAfter.agentMemory?.consent) {
        saveMemory(recordFailurePattern(wsAfter.agentMemory,
          { id: newId(), pattern: `run failed after ${outcome.steps} steps` }));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The agent couldn't run. Please try again.");
    } finally {
      setRunning(false);
      onCreditsChanged();
    }
  }

  function examGoal() {
    const parts = ["Prepare me for my exam."];
    if (course.trim()) parts.push(`Course: ${course.trim()}.`);
    if (examDate) parts.push(`Exam date: ${examDate}.`);
    parts.push("Inspect my materials, due cards and weak topics first, then propose a dated revision plan and any targeted generation within my budget.");
    return parts.join(" ");
  }

  async function approve(proposal: AgentProposal) {
    setError("");
    try {
      const ws = readWorkspace();
      if (proposal.kind === "create-tasks") {
        const now = new Date().toISOString();
        const tasks = proposal.tasks.map((t) => ({
          id: newId(), title: t.title, course: t.course, dueAt: t.dueAt, completed: false, createdAt: now,
        }));
        let next: WorkspaceData = { ...ws, tasks: [...ws.tasks, ...tasks] };
        if (next.agentMemory?.consent) {
          next = { ...next, agentMemory: recordPlanAdherence(next.agentMemory,
            { planned: tasks.length, completed: 0, source: "approved-proposal" }) };
        }
        save(next);
        setDecided((d) => ({ ...d, [proposal.id]: `Done — ${tasks.length} tasks added to your planner.` }));
      } else if (proposal.kind === "memory") {
        if (!ws.agentMemory?.consent) {
          setDecided((d) => ({ ...d, [proposal.id]: "Turn on self-learning below first — nothing was remembered." }));
          return;
        }
        saveMemory(applyApprovedMemoryProposal(ws.agentMemory, proposal.proposal, "approved-proposal", new Date(), newId()));
        setDecided((d) => ({ ...d, [proposal.id]: "Remembered. See “What your agent has learned” to forget it any time." }));
      } else if (proposal.kind === "generate-study-set" || proposal.kind === "generate-textbook") {
        const meta = (ws.documentMeta ?? []).find((d) => d.path === proposal.documentPath);
        const md = meta?.markdown
          ? { markdown: meta.markdown.markdown, markdownConfidence: meta.markdown.confidence } : {};
        const endpoint = proposal.kind === "generate-study-set" ? "/api/study-set" : "/api/textbook";
        const response = await fetch(endpoint, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ storagePath: proposal.documentPath, programme: programme ?? undefined, ...md }),
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error || "Generation failed — check your document credits.");
        const createdAt = new Date().toISOString();
        const fresh = readWorkspace();
        if (proposal.kind === "generate-study-set") {
          save({
            ...fresh,
            decks: [...fresh.decks, { id: newId(), title: body.title, course: proposal.course,
              cards: (body.flashcards ?? []).map((c: { front: string; back: string }) => ({ id: newId(), ...c })), createdAt }],
            quizzes: [...fresh.quizzes, { id: newId(), title: body.quiz.title, course: proposal.course,
              format: body.quiz.format, questions: body.quiz.questions, createdAt }],
          });
          setDecided((d) => ({ ...d, [proposal.id]: `Done — deck + quiz saved: “${body.title}”.` }));
        } else {
          save({ ...fresh, textbooks: [...fresh.textbooks,
            { id: newId(), title: body.chapter.title, course: proposal.course, chapter: body.chapter, createdAt }] });
          setDecided((d) => ({ ...d, [proposal.id]: `Done — chapter saved: “${body.chapter.title}”.` }));
        }
      } else if (proposal.kind === "council-explain") {
        // Topic text only — document markdown never goes to council models here.
        const response = await fetch("/api/assistant", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            messages: [{ role: "user", content: `Explain ${proposal.topic} for exam revision, with one worked example and one common mistake.` }],
            programme: programme ?? undefined, council: true,
          }),
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error || "The council couldn't reply.");
        setDecided((d) => ({ ...d, [proposal.id]: body.answer }));
      }
      appendAudit([{
        id: newId(), at: new Date().toISOString(), action: "approved",
        detail: proposal.label, costAssistant: proposal.costAssistant,
        costDocument: proposal.costDocument, approval: "approved",
      }]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That action failed. Nothing else was changed.");
    } finally {
      onCreditsChanged();
    }
  }

  function decline(proposal: AgentProposal) {
    setDecided((d) => ({ ...d, [proposal.id]: "Declined — nothing ran and nothing was charged for this." }));
    appendAudit([{
      id: newId(), at: new Date().toISOString(), action: "declined",
      detail: proposal.label, costAssistant: 0, costDocument: 0, approval: "declined",
    }]);
  }

  function feedback(rating: "up" | "down") {
    if (!memory.consent) { setError("Turn on self-learning below so feedback can be remembered."); return; }
    saveMemory(recordFeedback(memory, { id: newId(), rating }));
    setError("");
  }

  return (
    <div className="agent-panel" aria-label="Agent mode">
      <div className="agent-panel-head">
        <span><Bot size={15} aria-hidden="true" /> Agent mode</span>
        <span className="agent-price">
          {AGENT_PRICING.baseRunAssistantCredits} assistant credits per run, read tools + plan included ·
          max {AGENT_PRICING.maxSteps} steps · write/spend only after your approval
        </span>
      </div>
      <p className="agent-honest">
        Not fine-tuned: a knowledge pack about Colosseum, tools over your own materials, and a
        checked harness. It learns your patterns only if you turn that on below — never trained
        on your documents, and documents stay Gemini-only.
      </p>
      <div className="agent-exam-row">
        <button type="button" className="agent-exam-button" disabled={running || !online}
          onClick={() => void run(examGoal())}>
          <GraduationCap size={15} aria-hidden="true" /> Prepare me for my exam
        </button>
        <label>Course
          <input value={course} onChange={(e) => setCourse(e.target.value)} placeholder="e.g. DBMS" maxLength={120} />
        </label>
        <label>Exam date
          <input type="date" value={examDate} onChange={(e) => setExamDate(e.target.value)} />
        </label>
        <label>Budget (assistant credits)
          <input type="number" min={0} max={40} value={budget}
            onChange={(e) => setBudget(Math.max(0, Math.min(40, Number(e.target.value) || 0)))} />
        </label>
      </div>
      <div className="agent-goal-row">
        <input value={goal} onChange={(e) => setGoal(e.target.value)} maxLength={3000}
          placeholder="Or give the agent a goal — e.g. find where triggers are explained in my slides and drill my weakest topic"
          aria-label="Agent goal" />
        <button type="button" disabled={running || !online || !goal.trim()} onClick={() => void run(goal)}>
          {running ? "Running…" : "Run agent"}
        </button>
      </div>
      {!online && <p className="agent-note">Agent mode needs a connection. Your materials and learned panel stay readable offline.</p>}
      {error && <p className="assistant-error" role="alert">{error}</p>}

      {result && (
        <div className="agent-result">
          <RichText text={result.answer} className="assistant-rich-text" />
          <p className="agent-note">
            {result.steps} step{result.steps === 1 ? "" : "s"} · base {result.credits.baseAssistant} assistant credits
            {result.proposals.length > 0 &&
              ` · proposed ${result.credits.proposedAssistant} assistant + ${result.credits.proposedDocument} document credits (only if you approve)`}
          </p>
          {result.citations.length > 0 && (
            <p className="agent-note">
              Evidence ({result.confidence} confidence): {result.citations.map((c) => c.citation).join(" ")}
              {" "}· retrieval is BM25 keyword + heading hybrid over your markdown, not vector search.
            </p>
          )}
          {result.loop.length > 0 && (
            <ol className="agent-loop" aria-label="Agent loop progress">
              {result.loop.map((entry, i) => (
                <li key={i}><strong>{entry.phase}</strong> · step {entry.iteration} — {entry.detail}</li>
              ))}
            </ol>
          )}
          {result.escalation && (
            <div className="agent-approval">
              <strong>Your call needed</strong>
              <p>{result.escalation.evidence}</p>
              <div className="agent-approval-actions">
                {result.escalation.options.map((option) => (
                  <button key={option} type="button" disabled={running || !online}
                    onClick={() => { setGoal(option); void run(`${option}. Exam date: ${examDate || "ask me"}.`); }}>
                    {option}
                  </button>
                ))}
              </div>
              <p className="agent-note">Add the exam date above, then pick — the agent prepares, you decide.</p>
            </div>
          )}
          {result.deepLinks.map((link) => (
            <a key={link.href} className="agent-deep-link" href={link.href}>{link.label}</a>
          ))}
          {result.proposals.map((proposal) => (
            <div className="agent-approval" key={proposal.id}>
              <strong>Approval needed</strong>
              <p>{proposal.label}</p>
              <p className="agent-note">
                Cost: {proposal.costAssistant} assistant + {proposal.costDocument} document credits.
                Nothing runs or is charged until you approve.
              </p>
              {proposal.kind === "create-tasks" && (
                <ul className="agent-task-preview">
                  {proposal.tasks.slice(0, 6).map((t, i) => (
                    <li key={i}>{new Date(t.dueAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })} — {t.title}</li>
                  ))}
                  {proposal.tasks.length > 6 && <li>…and {proposal.tasks.length - 6} more</li>}
                </ul>
              )}
              {decided[proposal.id] ? (
                <div className="agent-decided"><RichText text={decided[proposal.id]} className="assistant-rich-text" /></div>
              ) : (
                <div className="agent-approval-actions">
                  <button type="button" className="agent-approve" onClick={() => void approve(proposal)}>
                    <Check size={14} aria-hidden="true" /> Approve
                  </button>
                  <button type="button" onClick={() => decline(proposal)}>
                    <X size={14} aria-hidden="true" /> Decline
                  </button>
                </div>
              )}
            </div>
          ))}
          <div className="agent-feedback">
            <span>Was this useful?</span>
            <button type="button" aria-label="Thumbs up" onClick={() => feedback("up")}><ThumbsUp size={13} /></button>
            <button type="button" aria-label="Thumbs down" onClick={() => feedback("down")}><ThumbsDown size={13} /></button>
          </div>
        </div>
      )}

      <div className="agent-learned">
        <button type="button" className="agent-learned-toggle" aria-expanded={showLearned}
          onClick={() => setShowLearned((v) => !v)}>
          What your agent has learned {showLearned ? "▾" : "▸"}
        </button>
        {showLearned && (
          <div className="agent-learned-body">
            <label className="agent-consent">
              <input type="checkbox" checked={memory.consent}
                onChange={(e) => saveMemory({ ...memory, consent: e.target.checked, updatedAt: new Date().toISOString() })} />
              <span>
                Let my agent learn my patterns (style, topic mastery from my quiz/flashcard results,
                exam dates, plan pacing, corrections). Stored in my synced workspace, included in
                account export, deleted with my account. Not trained on my documents; never shared
                across students. Off = no learning and no memory read.
              </span>
            </label>
            {memory.consent ? (
              <>
                <p className="agent-note">
                  Pacing factor {memory.pacing.factor} ({memory.pacing.completed}/{memory.pacing.planned} planned tasks completed) ·
                  mastery fades toward unknown over ~45 days so stale topics stop steering plans.
                </p>
                {memory.style && (
                  <p>Explanation style: {memory.style}{" "}
                    <button type="button" onClick={() => saveMemory(forgetMemoryItem(memory, "style", ""))}>Forget</button></p>
                )}
                {memory.topics.length > 0 && (
                  <ul className="agent-learned-list">
                    {[...memory.topics].sort((a, b) => effectiveMastery(a) - effectiveMastery(b)).map((t) => (
                      <li key={t.topic}>
                        {t.topic} — {Math.round(effectiveMastery(t) * 100)}% mastery ({t.correct}/{t.attempts})
                        <button type="button" aria-label={`Forget ${t.topic}`}
                          onClick={() => saveMemory(forgetMemoryItem(memory, "topic", t.topic))}><Trash2 size={12} /></button>
                      </li>
                    ))}
                  </ul>
                )}
                {memory.exams.map((exam) => (
                  <p key={exam.id}>Exam: {exam.course} on {exam.date}{" "}
                    <button type="button" onClick={() => saveMemory(forgetMemoryItem(memory, "exam", exam.id))}>Forget</button></p>
                ))}
                {memory.corrections.map((c) => (
                  <p key={c.id}>Correction: {c.text}{" "}
                    <button type="button" onClick={() => saveMemory(forgetMemoryItem(memory, "correction", c.id))}>Forget</button></p>
                ))}
                {memory.gaps.length > 0 && (
                  <p className="agent-note">Knowledge gaps logged (agent said don’t-know): {memory.gaps.map((g) => g.topic).join("; ")}</p>
                )}
                {memory.failures.length > 0 && (
                  <p className="agent-note">Failure patterns for eval review (no document content): {memory.failures.map((f) => f.pattern).join("; ")}</p>
                )}
                <p className="agent-note">{memory.feedback.length} feedback rating{memory.feedback.length === 1 ? "" : "s"} remembered.</p>
                <button type="button" className="agent-forget-all"
                  onClick={() => saveMemory(forgetAllMemory())}>
                  Forget everything my agent has learned
                </button>
              </>
            ) : (
              <p className="agent-note">Self-learning is off. The agent still works — it just starts fresh every run.</p>
            )}
          </div>
        )}
      </div>

      {audit.length > 0 && (
        <details className="agent-audit">
          <summary>Agent audit log ({audit.length}) — actions, costs, approvals; no document content</summary>
          <ul>
            {[...audit].slice(-12).reverse().map((entry) => (
              <li key={entry.id}>
                {new Date(entry.at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
                {" · "}{entry.action} · {entry.detail}
                {(entry.costAssistant > 0 || entry.costDocument > 0) &&
                  ` · ${entry.costAssistant} assistant + ${entry.costDocument} document credits`}
                {entry.approval !== "not-needed" && ` · ${entry.approval}`}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
