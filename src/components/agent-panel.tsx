"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  ArrowRight, BookOpen, Crosshair, GraduationCap, HeartHandshake,
  Minus, Plus, Search, Send, ThumbsDown, ThumbsUp, Trash2, TriangleAlert, WifiOff,
} from "lucide-react";
import { EddyOrb } from "@/components/eddy-orb";
import {
  deriveEddyState, EDDY_STATE_COPY,
  type EddyState, type ProposalOutcome,
} from "@/lib/eddy-state";
import { RichText } from "@/components/rich-text";
import {
  activeWorkspaceUserId, newId, readWorkspace, writeWorkspace, WORKSPACE_EVENT,
  type WorkspaceData,
} from "@/lib/local-workspace";
import {
  agentSettingsResult, detectAgentSettingsIntent,
  type AgentProposal, type AgentRunResult,
} from "@/lib/agent";
import { buildAgentSnapshot } from "@/lib/agent-snapshot";
import { LogicalOperationKeys, operationSignature } from "@/lib/idempotency-client";
import { AgentApprovalCard } from "@/components/agent-approval-card";
import {
  approvalHeaderValue, approvalIdempotencyKey, proposalAuditDetail, verifyApproval,
} from "@/lib/agent-approval";
import { AGENT_PRICING } from "@/lib/agent-knowledge";
import {
  EMPTY_AGENT_MEMORY, applyApprovedMemoryProposal, effectivePacing, exportAgentMemory, forgetAllMemory,
  forgetMemoryItem, recordFeedback, withConsent, recordGap, recordPlanAdherence, topicEvidence, topicMemoryKey,
  type AgentMemory,
} from "@/lib/agent-memory";
import { countLabel } from "@/lib/plural";
import type { ProgrammeSelection } from "@/lib/programme";

const PHASE_LABEL: Record<string, string> = {
  plan: "Planned", act: "Looked", observe: "Saw", reflect: "Checked",
};

/**
 * Eddy panel: named entry in the assistant and top bar, exam-prep flagship,
 * approval cards for every write/spend proposal, audit log, and the
 * "What Eddy has learned" panel with consent + forget controls.
 * Honest copy throughout: no fine-tuning claim — knowledge pack +
 * tools + harness, and self-learning = your patterns, not your documents.
 * UI only: run/approve/decline/consent behaviour and costs are unchanged.
 */
export function AgentPanel({ online, programme, onCreditsChanged, onStateChange, inDrawer = false }: {
  online: boolean;
  programme: ProgrammeSelection | null;
  onCreditsChanged: () => void;
  onStateChange?: (state: EddyState) => void;
  inDrawer?: boolean;
}) {
  const uid = useId().replace(/:/g, "");
  const [workspace, setWorkspace] = useState<WorkspaceData>(() => readWorkspace());
  const [goal, setGoal] = useState("");
  const [course, setCourse] = useState("");
  const [examDate, setExamDate] = useState("");
  const [budget, setBudget] = useState(5);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<AgentRunResult | null>(null);
  const [decided, setDecided] = useState<Record<string, string>>({});
  // Settled outcome per card, so a declined/expired/blocked card
  // can never be derived or labelled as completed (Stage 4).
  const [outcomes, setOutcomes] = useState<Record<string, ProposalOutcome>>({});
  // Last run/approved-action failure only — form hints and storage
  // warnings use `error` without flipping Eddy to failed.
  const [actionFailed, setActionFailed] = useState(false);
  const [busyProposal, setBusyProposal] = useState("");
  const [feedbackGiven, setFeedbackGiven] = useState<"" | "up" | "down">("");
  const [showLearned, setShowLearned] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  // Kill switch (Stage 5): learned from a refused run/approval;
  // proposals on screen are revoked and paid triggers disable,
  // while settings intents and the learned panel stay usable.
  const [agentDisabled, setAgentDisabled] = useState(false);
  useEffect(() => {
    if (!result?.proposals.length) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 20_000);
    return () => window.clearInterval(timer);
  }, [result]);
  const courseRef = useRef<HTMLInputElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const learnedRef = useRef<HTMLDivElement>(null);
  const operationKeys = useRef(new LogicalOperationKeys());

  useEffect(() => {
    const sync = () => setWorkspace(readWorkspace());
    sync();
    window.addEventListener(WORKSPACE_EVENT, sync);
    return () => window.removeEventListener(WORKSPACE_EVENT, sync);
  }, []);

  // One honest state for orb, Ask Eddy button, header and the
  // aria-live status (src/lib/eddy-state.ts): thinking/working only
  // while work really runs, completed only on real success.
  const eddyState: EddyState = deriveEddyState({
    running,
    working: Boolean(busyProposal),
    failed: actionFailed,
    resultStatus: result?.status ?? null,
    escalation: Boolean(result?.escalation),
    proposals: result?.proposals ?? [],
    outcomes,
    revoked: agentDisabled,
    nowMs,
  });
  useEffect(() => { onStateChange?.(eddyState); }, [eddyState, onStateChange]);

  function decide(id: string, message: string, outcome: ProposalOutcome) {
    setDecided((d) => ({ ...d, [id]: message }));
    setOutcomes((o) => ({ ...o, [id]: outcome }));
  }

  const memory: AgentMemory = workspace.agentMemory ?? EMPTY_AGENT_MEMORY;
  const audit = workspace.agentAudit ?? [];
  const baseCost = AGENT_PRICING.baseRunAssistantCredits;
  const budgetTooLow = budget < baseCost;

  function save(next: WorkspaceData): boolean {
    const ok = writeWorkspace(next);
    if (!ok) setError("This browser's storage is full — the change could not be saved here.");
    setWorkspace(readWorkspace());
    return ok;
  }
  function saveMemory(next: AgentMemory) { save({ ...readWorkspace(), agentMemory: next }); }
  function appendAudit(entries: WorkspaceData["agentAudit"]) {
    const ws = readWorkspace();
    save({ ...ws, agentAudit: [...(ws.agentAudit ?? []), ...(entries ?? [])].slice(-200) });
  }

  async function run(runGoal: string) {
    // Deterministic settings actions: free, offline-safe, never sent
    // to the model (Eddy audit Stage 1 — consent is a UI toggle).
    const settingsIntent = detectAgentSettingsIntent(runGoal);
    if (settingsIntent && !running) {
      const ws = readWorkspace();
      const current = ws.agentMemory ?? EMPTY_AGENT_MEMORY;
      let nextMemory = current;
      if (settingsIntent.kind === "consent-on") nextMemory = withConsent(current, true);
      if (settingsIntent.kind === "consent-off") nextMemory = withConsent(current, false);
      if (nextMemory !== current) saveMemory(nextMemory);
      setError(""); setDecided({}); setOutcomes({}); setActionFailed(false); setFeedbackGiven("");
      setResult(agentSettingsResult(settingsIntent, current.consent));
      setGoal("");
      if (settingsIntent.kind !== "settings-help") {
        setShowLearned(true);
        window.setTimeout(() => learnedRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }), 50);
      }
      return;
    }
    const ownerId = activeWorkspaceUserId();
    if (!ownerId) { setError("Sign in again to ask Eddy."); setActionFailed(true); return; }
    if (!runGoal.trim() || running) return;
    setRunning(true); setError(""); setResult(null); setDecided({}); setOutcomes({}); setActionFailed(false); setFeedbackGiven("");
    // Logical operation = goal + budget; a lost-response retry
    // reuses the key (snapshot drift then 409s honestly, no charge).
    const operation = operationSignature(["agent", runGoal.trim(), budget]);
    try {
      const ws = readWorkspace();
      const response = await fetch("/api/agent", {
        method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": operationKeys.current.keyFor(operation) },
        body: JSON.stringify({
          goal: runGoal.trim(),
          budgetAssistantCredits: budget,
          snapshot: buildAgentSnapshot(ws, ownerId),
          // Consent off = memory is not even sent.
          memory: ws.agentMemory?.consent ? ws.agentMemory : undefined,
        }),
      });
      operationKeys.current.responseReceived(operation);
      const body = await response.json().catch(() => ({}));
      if (body.agentDisabled) setAgentDisabled(true);
      if (!response.ok) throw new Error(body.error || "Eddy couldn't run.");
      const outcome = body as AgentRunResult;
      setResult(outcome);
      appendAudit(outcome.audit);
      const wsAfter = readWorkspace();
      if (outcome.gapTopic && wsAfter.agentMemory?.consent) {
        saveMemory(recordGap(wsAfter.agentMemory, { id: newId(), topic: outcome.gapTopic }));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Eddy couldn't run. Please try again.");
      setActionFailed(true);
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

  function proposalAuditEntry(
    action: string, proposal: AgentProposal,
    approval: "approved" | "declined", withCosts = false,
  ) {
    // Minimised (Stage 3): kind/provenance/counts + hash only —
    // never the label, topic, correction or course text.
    return {
      id: newId(), at: new Date().toISOString(), action,
      detail: proposalAuditDetail(proposal),
      costAssistant: withCosts ? proposal.costAssistant : 0,
      costDocument: withCosts ? proposal.costDocument : 0,
      approval, approvalHash: proposal.approvalHash,
    };
  }

  /**
   * Server consumption claim for local proposals (Stage 3): the
   * approval hash is claimed in Postgres before anything executes,
   * so another tab/device, or audit-log eviction, cannot replay it.
   * Retryable failures (offline, 503) execute nothing and leave the
   * card live; duplicates settle the card as already used.
   */
  async function claimLocalApproval(proposal: AgentProposal):
    Promise<{ ok: true; claimToken: string } | { ok: false; retryable: boolean; message: string }> {
    try {
      const response = await fetch("/api/agent/approval", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "claim", approvalHash: proposal.approvalHash,
          kind: proposal.kind, ownerId: proposal.ownerId,
          expiresAt: proposal.expiresAt,
          signature: proposal.approvalSignature ?? "",
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (response.ok && typeof body.claimToken === "string") {
        return { ok: true, claimToken: body.claimToken };
      }
      if (body.agentDisabled || body.code === "agent_disabled") {
        setAgentDisabled(true);
        return {
          ok: false, retryable: false,
          message: "Eddy is turned off right now, so this proposal was revoked — nothing ran and nothing was charged for it.",
        };
      }
      return {
        ok: false,
        retryable: response.status !== 409 && response.status !== 410 && response.status !== 403,
        message: body.error || "This approval couldn’t be checked safely, so nothing ran. Please try again.",
      };
    } catch {
      return {
        ok: false, retryable: true,
        message: "Couldn’t reach Colosseum to confirm this approval hasn’t already been used, so nothing ran. Check your connection and approve again before it expires.",
      };
    }
  }

  async function settleLocalApproval(
    proposal: AgentProposal, claimToken: string, outcome: "completed" | "failed",
  ): Promise<boolean> {
    try {
      const response = await fetch("/api/agent/approval", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "settle", approvalHash: proposal.approvalHash, claimToken, outcome,
        }),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async function approve(proposal: AgentProposal) {
    if (busyProposal || decided[proposal.id]) return;
    if (agentDisabled) {
      decide(proposal.id,
        "Eddy is turned off right now, so this proposal was revoked — nothing ran and nothing was charged for it.", "blocked");
      return;
    }
    // Bound-approval gate: exact params/cost/owner/expiry/provenance
    // hash re-verified, local consumed record checked, before the
    // server single-use claim and any execution.
    const ownerId = activeWorkspaceUserId() ?? "";
    const consumed = (readWorkspace().agentAudit ?? [])
      .filter((entry) => entry.approval === "approved" && entry.approvalHash)
      .map((entry) => entry.approvalHash as string);
    const check = verifyApproval(proposal, ownerId, consumed);
    if (!check.ok) {
      decide(proposal.id, check.message, "blocked");
      appendAudit([proposalAuditEntry(`approval-${check.reason}`, proposal, "declined")]);
      return;
    }
    setBusyProposal(proposal.id);
    setError(""); setActionFailed(false);
    try {
      if (proposal.kind === "create-tasks" || proposal.kind === "memory") {
        // Pre-checks that must not burn the approval come first.
        if (proposal.kind === "memory" && !readWorkspace().agentMemory?.consent) {
          decide(proposal.id, "Turn on self-learning above first — nothing was remembered.", "blocked");
          return;
        }
        const claim = await claimLocalApproval(proposal);
        if (!claim.ok) {
          appendAudit([proposalAuditEntry("approval-claim-failed", proposal, "declined")]);
          if (claim.retryable) setError(claim.message);
          else decide(proposal.id, claim.message, "blocked");
          return;
        }
        // Execute + append the approved audit entry in one local
        // write, after the server claim: append-before-execute
        // locally, consumption-before-execute on the server.
        const ws = readWorkspace();
        if (proposal.kind === "memory" && !ws.agentMemory?.consent) {
          // Consent was turned off (maybe another tab) while the
          // claim was in flight: release and remember nothing.
          await settleLocalApproval(proposal, claim.claimToken, "failed");
          decide(proposal.id, "Self-learning is off, so nothing was remembered.", "blocked");
          return;
        }
        const auditEntry = proposalAuditEntry("approved", proposal, "approved", true);
        let next: WorkspaceData;
        let doneMessage: string;
        if (proposal.kind === "create-tasks") {
          const now = new Date().toISOString();
          // Re-dedupe at execution (Stage 4): a task added since the
          // proposal was issued must not be duplicated, and only
          // tasks actually added count toward pacing.
          const existingKeys = new Set(ws.tasks.filter((t) => !t.completed)
            .map((t) => `${t.course.trim().toLowerCase()}|${t.title.trim().toLowerCase()}`));
          const tasks = proposal.tasks
            .filter((t) => !existingKeys.has(`${t.course.trim().toLowerCase()}|${t.title.trim().toLowerCase()}`))
            .map((t) => ({
              id: newId(), title: t.title, course: t.course, dueAt: t.dueAt,
              completed: false, createdAt: now, source: "eddy" as const,
            }));
          next = { ...ws, tasks: [...ws.tasks, ...tasks] };
          if (next.agentMemory?.consent && tasks.length) {
            next = { ...next, agentMemory: recordPlanAdherence(next.agentMemory,
              { planned: tasks.length, completed: 0, source: "approved-proposal" }) };
          }
          doneMessage = tasks.length
            ? `Done — ${countLabel(tasks.length, "task")} added to your planner. You've got this.`
            : "Those tasks are already in your planner, so nothing was duplicated.";
        } else {
          next = { ...ws, agentMemory: applyApprovedMemoryProposal(
            ws.agentMemory as AgentMemory, proposal.proposal, "approved-proposal", new Date(), newId()) };
          doneMessage = "Remembered. See “What Eddy has learned” to forget it any time.";
        }
        next = { ...next, agentAudit: [...(next.agentAudit ?? []), auditEntry].slice(-200) };
        if (!writeWorkspace(next)) {
          // Definite no-effect failure: release the claim so the
          // same card can be approved again once storage frees up.
          await settleLocalApproval(proposal, claim.claimToken, "failed");
          setError("This browser's storage is full — nothing was saved, and this approval was released so you can approve it again.");
          setActionFailed(true);
          return;
        }
        setWorkspace(readWorkspace());
        decide(proposal.id, doneMessage, "done");
        // If this settle is lost, the claim lease still blocks any
        // replay until after the proposal expires, and the local
        // audit entry above is the fast-path record.
        await settleLocalApproval(proposal, claim.claimToken, "completed");
        return;
      }
      const ws = readWorkspace();
      if (proposal.kind === "generate-study-set" || proposal.kind === "generate-textbook") {
        const meta = (ws.documentMeta ?? []).find((d) => d.path === proposal.documentPath);
        const md = meta?.markdown
          ? { markdown: meta.markdown.markdown, markdownConfidence: meta.markdown.confidence } : {};
        const endpoint = proposal.kind === "generate-study-set" ? "/api/study-set" : "/api/textbook";
        const response = await fetch(endpoint, {
          method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": approvalIdempotencyKey(proposal.approvalHash), "x-eddy-approval": approvalHeaderValue(proposal) },
          body: JSON.stringify({ storagePath: proposal.documentPath, programme: programme ?? undefined, ...md }),
        });
        const body = await response.json().catch(() => ({}));
        if (body.agentDisabled) setAgentDisabled(true);
        if (!response.ok) throw new Error(body.error || "Generation failed — check your document credits.");
        const createdAt = new Date().toISOString();
        const fresh = readWorkspace();
        if (proposal.kind === "generate-study-set") {
          const saved = save({
            ...fresh,
            decks: [...fresh.decks, { id: newId(), title: body.title, course: proposal.course,
              cards: (body.flashcards ?? []).map((c: { front: string; back: string; topic?: string }) => ({ id: newId(), ...c })), createdAt }],
            quizzes: [...fresh.quizzes, { id: newId(), title: body.quiz.title, course: proposal.course,
              format: body.quiz.format, questions: body.quiz.questions, createdAt }],
          });
          if (saved) decide(proposal.id, `Done — deck and quiz saved: “${body.title}”.`, "done");
          else setActionFailed(true);
        } else {
          const saved = save({ ...fresh, textbooks: [...fresh.textbooks,
            { id: newId(), title: body.chapter.title, course: proposal.course, chapter: body.chapter, createdAt }] });
          if (saved) decide(proposal.id, `Done — chapter saved: “${body.chapter.title}”.`, "done");
          else setActionFailed(true);
        }
      } else if (proposal.kind === "council-explain") {
        // Topic text only — document markdown never goes to council models here.
        const response = await fetch("/api/assistant", {
          method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": approvalIdempotencyKey(proposal.approvalHash), "x-eddy-approval": approvalHeaderValue(proposal) },
          body: JSON.stringify({
            messages: [{ role: "user", content: `Explain ${proposal.topic} for exam revision, with one worked example and one common mistake.` }],
            programme: programme ?? undefined, council: true,
          }),
        });
        const body = await response.json().catch(() => ({}));
        if (body.agentDisabled) setAgentDisabled(true);
        if (!response.ok) throw new Error(body.error || "The council couldn't reply.");
        decide(proposal.id, body.answer, "done");
      }
      appendAudit([proposalAuditEntry("approved", proposal, "approved", true)]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That action failed. Nothing else was changed.");
      setActionFailed(true);
    } finally {
      setBusyProposal("");
      onCreditsChanged();
    }
  }

  function decline(proposal: AgentProposal) {
    setActionFailed(false);
    decide(proposal.id, "Declined — nothing ran and nothing was charged for this.", "declined");
    appendAudit([proposalAuditEntry("declined", proposal, "declined")]);
  }

  function feedback(rating: "up" | "down") {
    if (!memory.consent) { setError("Turn on self-learning above so feedback can be remembered."); return; }
    saveMemory(recordFeedback(memory, { id: newId(), rating }));
    setFeedbackGiven(rating);
    setError("");
  }

  // The visible intro and the aria-live status are the same line,
  // driven by the same state as the orb and header. Degraded and
  // refund wording comes from the result itself, never assumed.
  const degradedNote = result?.degraded
    ? result.credits.refundStatus === "refunded"
      ? " Degraded mode: the model didn't complete, so this is Eddy's deterministic fallback and the base charge was refunded."
      : result.credits.refundStatus === "refund-failed"
        ? " Degraded mode: the model didn't complete, so this is Eddy's deterministic fallback; the refund could not be confirmed, so the base charge stands."
        : " Degraded mode: the model didn't complete, so this is Eddy's deterministic fallback."
    : "";
  const statusLine = agentDisabled
    ? "Eddy is turned off right now. Any proposals below were revoked and nothing was charged; the study assistant still works as normal."
    : !online && eddyState !== "awaiting-approval"
    ? "Offline just now — your materials and learned panel stay readable."
    : eddyState === "thinking"
      ? "Eddy is thinking — reading your materials and checking your weak spots…"
      : eddyState === "working"
        ? "Eddy is working on the exact action you approved…"
        : eddyState === "awaiting-approval"
          ? `Eddy is waiting for your approval below — nothing has run or been charged yet.${!online ? " You're offline, so approving waits for a connection; declining still works." : ""}${degradedNote}`
          : eddyState === "needs-intervention"
            ? `Eddy needs your call before going further — nothing runs until you decide.${degradedNote}`
            : eddyState === "failed"
              ? "That didn't complete, and nothing was marked done. The detail is below; you can try again."
              : eddyState === "completed"
                ? `Completed — here's what Eddy found.${degradedNote}`
                : "Tell Eddy your goal. It inspects first, proposes a plan, and acts only after your approval.";

  return (
    <div className={`agent-panel${inDrawer ? " in-drawer" : ""}`} aria-label="Ask Eddy" data-eddy-state={eddyState}>
      <p className="agent-sr-status" role="status" aria-live="polite">{statusLine}</p>

      {!inDrawer && (
        <div className="agent-panel-head">
          <span className="agent-panel-name"><EddyOrb size={34} state={eddyState} /> Eddy
            <span className={`agent-state-pill is-${eddyState}`}>{EDDY_STATE_COPY[eddyState].label}</span>
          </span>
          <span className="agent-price-pill">{baseCost} assistant credits per run</span>
        </div>
      )}

      <p className="agent-intro">{statusLine}</p>
      {agentDisabled && (
        <p className="agent-offline" role="status">
          Eddy is turned off right now — runs and approvals are paused and nothing is
          charged. Your learned panel and self-learning toggle below still work.
        </p>
      )}

      <div className="agent-chips" role="group" aria-label="Starters">
        <button type="button" className="agent-chip" disabled={running}
          onClick={() => { courseRef.current?.focus(); courseRef.current?.scrollIntoView({ block: "center", behavior: "smooth" }); }}>
          <GraduationCap size={16} aria-hidden="true" /> Exam prep
        </button>
        <button type="button" className="agent-chip" disabled={running || !online || agentDisabled}
          onClick={() => void run("Find my weakest topics from my due cards, lapses and quiz results, and tell me what to drill first today.")}>
          <Crosshair size={16} aria-hidden="true" /> My weakest topics
        </button>
        <button type="button" className="agent-chip" disabled={running}
          onClick={() => {
            setGoal((g) => g.trim() ? g : "Find where … is explained in my materials, and quote the section.");
            composerRef.current?.focus();
          }}>
          <Search size={16} aria-hidden="true" /> Find in my materials
        </button>
      </div>

      <section className="agent-exam-card" aria-label="Exam preparation">
        <div className="agent-exam-fields">
          <label>Course
            <input ref={courseRef} value={course} onChange={(e) => setCourse(e.target.value)} placeholder="e.g. DBMS" maxLength={120} />
          </label>
          <label>Exam date
            <input type="date" value={examDate} min={new Date().toISOString().slice(0, 10)} onChange={(e) => setExamDate(e.target.value)} />
          </label>
        </div>
        <div className="agent-budget">
          <span className="agent-budget-label" id={`agent-budget-label-${uid}`}>Budget for this run</span>
          <div className="agent-budget-stepper" role="group" aria-labelledby={`agent-budget-label-${uid}`}>
            <button type="button" aria-label="Lower budget" disabled={budget <= 0}
              onClick={() => setBudget((b) => Math.max(0, b - 1))}><Minus size={16} aria-hidden="true" /></button>
            <input type="number" min={0} max={40} value={budget} aria-label="Budget in assistant credits"
              onChange={(e) => setBudget(Math.max(0, Math.min(40, Number(e.target.value) || 0)))} />
            <button type="button" aria-label="Raise budget" disabled={budget >= 40}
              onClick={() => setBudget((b) => Math.min(40, b + 1))}><Plus size={16} aria-hidden="true" /></button>
            <span className="agent-budget-unit">assistant credits</span>
          </div>
          <div className="agent-budget-meter" aria-hidden="true">
            <span style={{ width: `${Math.min(100, budget === 0 ? 0 : (baseCost / Math.max(budget, baseCost)) * 100)}%` }} />
          </div>
          <p className="agent-note">
            {budgetTooLow
              ? `A run costs ${baseCost} credits, so Eddy will refuse this budget before spending anything. Raise it to at least ${baseCost}.`
              : `The run itself is ${baseCost} credits (reading + plan included, up to ${AGENT_PRICING.maxSteps} steps). Anything extra is proposed first and only charged if you approve.`}
          </p>
        </div>
        <button type="button" className="agent-exam-button" disabled={running || !online || agentDisabled}
          onClick={() => void run(examGoal())}>
          <GraduationCap size={17} aria-hidden="true" />
          {running ? "Eddy is thinking…" : "Prepare me for my exam"}
        </button>
      </section>

      <div className="agent-composer">
        <label className="agent-composer-label" htmlFor={`agent-goal-${uid}`}>Or give Eddy any goal</label>
        <div className="agent-composer-box">
          <textarea
            id={`agent-goal-${uid}`}
            ref={composerRef}
            className="agent-composer-input"
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (!running && goal.trim() && (online || detectAgentSettingsIntent(goal))) void run(goal);
              }
            }}
            maxLength={3000}
            rows={2}
            placeholder="e.g. Drill my weakest topic from my slides"
          />
          <button type="button" className="agent-send" disabled={running || !goal.trim() || ((agentDisabled || !online) && !detectAgentSettingsIntent(goal))}
            aria-label="Ask Eddy" onClick={() => void run(goal)}>
            <Send size={17} aria-hidden="true" />
          </button>
        </div>
        <p className="agent-note agent-composer-hint">
          Enter to ask · Shift + Enter for a new line
          {goal.length > 2600 && <> · {countLabel(3000 - goal.length, "character")} left</>}
        </p>
      </div>

      {!online && (
        <p className="agent-offline" role="status">
          <WifiOff size={16} aria-hidden="true" />
          Eddy needs a connection to run. Your materials and the learned panel below stay readable offline.
        </p>
      )}
      {error && (
        <p className="agent-error" role="alert">
          <TriangleAlert size={16} aria-hidden="true" /> {error}
        </p>
      )}

      {running && (
        <div className="agent-thinking" aria-hidden="true">
          <EddyOrb size={40} state="thinking" />
          <div className="agent-skeleton">
            <span style={{ width: "72%" }} />
            <span style={{ width: "92%" }} />
            <span style={{ width: "54%" }} />
          </div>
        </div>
      )}

      {result && !running && (
        <div className="agent-result">
          <div className="agent-message">
            <div className="agent-message-head">
              <EddyOrb size={26} state={eddyState} />
              <strong>Eddy</strong>
              <span className={`agent-state-pill is-${eddyState}`}>{EDDY_STATE_COPY[eddyState].label}</span>
              <span className={`agent-confidence is-${result.confidence}`}>{result.confidence} confidence</span>
            </div>
            <RichText text={result.answer} className="assistant-rich-text agent-answer" />
            {result.snapshotNote && <p className="agent-note">{result.snapshotNote}</p>}
            <div className="agent-meta-chips">
              <span>{countLabel(result.steps, "step")}</span>
              {result.degraded && <span>Degraded mode — deterministic fallback</span>}
              <span>{result.credits.refundStatus === "refunded"
                ? "0 assistant credits used · base charge refunded"
                : result.credits.refundStatus === "refund-failed"
                  ? `${countLabel(result.credits.baseAssistant, "assistant credit")} used · refund could not be confirmed`
                  : `${countLabel(result.credits.baseAssistant, "assistant credit")} used`}</span>
              {result.proposals.length > 0 && (
                <span>
                  Proposed: {result.credits.proposedAssistant} assistant + {result.credits.proposedDocument} document credits, only if you approve
                </span>
              )}
            </div>
            {result.citations.length > 0 && (
              <div className="agent-citations">
                <span className="agent-citations-label">From your materials</span>
                <div className="agent-citation-chips">
                  {result.citations.map((c, i) => (
                    <span className="agent-citation-chip" key={`${c.citation}-${i}`} title={c.citation}>
                      <BookOpen size={13} aria-hidden="true" /> {c.document} — {c.section}
                    </span>
                  ))}
                </div>
                <p className="agent-note">Found by keyword + heading search over your own markdown — not vector search, and never another student&rsquo;s files.</p>
              </div>
            )}
          </div>

          {result.loop.length > 0 && (
            <details className="agent-loop-wrap" open={result.loop.length <= 6}>
              <summary>How Eddy got there ({countLabel(result.loop.length, "step")})</summary>
              <ol className="agent-loop" aria-label="Eddy progress">
                {result.loop.map((entry, i) => (
                  <li key={i} className={`is-${entry.phase}`}>
                    <span className="agent-loop-dot" aria-hidden="true" />
                    <span className="agent-loop-text">
                      <strong>{PHASE_LABEL[entry.phase] ?? entry.phase}</strong>
                      <span className="agent-loop-step">step {entry.iteration}</span>
                      {entry.detail}
                    </span>
                  </li>
                ))}
              </ol>
            </details>
          )}

          {result.escalation && (
            <div className="agent-escalation" role="group" aria-label="Your call needed">
              <strong><HeartHandshake size={17} aria-hidden="true" /> Your call needed</strong>
              <p className="agent-escalation-question">{result.escalation.question}</p>
              <p>{result.escalation.evidence}</p>
              <div className="agent-approval-actions">
                {result.escalation.options.map((option) => (
                  <button key={option} type="button" className="agent-option" disabled={running || !online}
                    onClick={() => { setGoal(option); void run(`${option}. Exam date: ${examDate || "ask me"}.`); }}>
                    {option} <ArrowRight size={15} aria-hidden="true" />
                  </button>
                ))}
              </div>
              <p className="agent-note">Add the exam date above, then pick — Eddy prepares, you decide. Picking starts a new run ({baseCost} credits).</p>
            </div>
          )}

          {result.deepLinks.length > 0 && (
            <div className="agent-deep-links">
              {result.deepLinks.map((link) => (
                <a key={link.href} className="agent-deep-link" href={link.href}>
                  {link.label} <ArrowRight size={14} aria-hidden="true" />
                </a>
              ))}
            </div>
          )}

          {result.proposals.map((proposal) => (
            <AgentApprovalCard
              key={proposal.id}
              proposal={proposal}
              decided={decided[proposal.id]}
              outcome={outcomes[proposal.id]}
              expired={Date.parse(proposal.expiresAt) <= nowMs}
              revoked={agentDisabled}
              busy={busyProposal === proposal.id}
              online={online}
              nowMs={nowMs}
              onApprove={() => void approve(proposal)}
              onDecline={() => decline(proposal)}
            />
          ))}

          <div className="agent-feedback">
            <span>{feedbackGiven ? "Thanks — noted." : "Was this useful?"}</span>
            <button type="button" aria-label="Thumbs up" aria-pressed={feedbackGiven === "up"}
              className={feedbackGiven === "up" ? "is-on" : ""} onClick={() => feedback("up")}>
              <ThumbsUp size={16} aria-hidden="true" />
            </button>
            <button type="button" aria-label="Thumbs down" aria-pressed={feedbackGiven === "down"}
              className={feedbackGiven === "down" ? "is-on" : ""} onClick={() => feedback("down")}>
              <ThumbsDown size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {!result && !running && !error && (
        <details className="agent-how">
          <summary>How Eddy works, honestly</summary>
          <p>
            Not fine-tuned: a knowledge pack about Colosseum, tools over your own materials, and a
            checked harness. It learns your patterns only if you turn that on above — never trained
            on your documents, and documents stay Gemini-only. Every write or spend waits for your
            approval, and the audit log records kind, cost and approval only — never your
            topics, corrections or document content.
          </p>
        </details>
      )}

      <label className="agent-consent agent-consent-visible">
        <input type="checkbox" checked={memory.consent}
          onChange={(e) => saveMemory(withConsent(memory, e.target.checked))} />
        <span className="agent-switch" aria-hidden="true"><span /></span>
        <span className="agent-consent-text">
          <strong>Let Eddy learn my patterns — self-learning {memory.consent ? "on" : "off"}</strong>
          Style, topic mastery, exam dates, pacing and corrections. Off by default; off means no
          learning and no memory read. You can also type “turn self-learning on” above — free.
        </span>
      </label>

      <div className="agent-learned" ref={learnedRef}>
        <button type="button" className="agent-learned-toggle" aria-expanded={showLearned}
          onClick={() => setShowLearned((v) => !v)}>
          <span>What Eddy has learned</span>
          <span className="agent-learned-state">{memory.consent ? "On" : "Off"}</span>
          <span aria-hidden="true">{showLearned ? "▾" : "▸"}</span>
        </button>
        {showLearned && (
          <div className="agent-learned-body">
            {!memory.consent && (
              <p className="agent-note">
                Self-learning is off, so Eddy starts fresh every run and does not read these patterns.
                Anything learned before is retained below until you download or forget it — turning
                learning off does not delete it.
              </p>
            )}
            <>
              <>
                {effectivePacing(memory).recent ? (
                  <p className="agent-note">
                    Recent pacing factor {effectivePacing(memory).factor} ({effectivePacing(memory).completed} of {countLabel(effectivePacing(memory).planned, "Eddy-planned task")} completed in the last 28 days, recency-weighted) ·
                    mastery fades toward unknown over about 45 days so stale topics stop steering plans.
                  </p>
                ) : (
                  <p className="agent-note">
                    No pacing pattern yet — that comes from completing planner tasks Eddy proposed.
                  </p>
                )}
                {!memory.style && memory.topics.length === 0 && memory.exams.length === 0 &&
                  memory.corrections.length === 0 && memory.gaps.length === 0 &&
                  memory.feedback.length === 0 && (
                  <p className="agent-note">
                    Eddy hasn&rsquo;t learned any patterns yet. Finish a quiz or flashcard
                    session and topic mastery will appear here — nothing is invented in the meantime.
                  </p>
                )}
                {memory.style && (
                  <div className="agent-learned-row">
                    <span>Explanation style: {memory.style}</span>
                    <button type="button" onClick={() => saveMemory(forgetMemoryItem(memory, "style", ""))}>Forget</button>
                  </div>
                )}
                {memory.topics.length > 0 && (
                  <ul className="agent-learned-list">
                    {[...memory.topics]
                      .sort((a, b) => topicEvidence(a).weakScore - topicEvidence(b).weakScore)
                      .map((t) => {
                      const evidence = topicEvidence(t);
                      const pct = evidence.displayPct;
                      return (
                        <li key={topicMemoryKey(t.topic, t.course)}>
                          <span className="agent-mastery-text">
                            <span>{t.topic}{t.course ? ` · ${t.course}` : ""}</span>
                            <span className="agent-note">~{pct}% mastery · {evidence.confidenceLabel} · {t.correct} of {countLabel(t.attempts, "attempt")} correct{evidence.stale ? " · stale" : ""}</span>
                            <span className="agent-mastery-bar" aria-hidden="true"><span style={{ width: `${pct}%` }} /></span>
                          </span>
                          <button type="button" aria-label={`Forget ${t.topic}`}
                            onClick={() => saveMemory(forgetMemoryItem(memory, "topic", topicMemoryKey(t.topic, t.course)))}>
                            <Trash2 size={15} aria-hidden="true" />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {memory.exams.map((exam) => (
                  <div className="agent-learned-row" key={exam.id}>
                    <span>Exam: {exam.course} on {exam.date}</span>
                    <button type="button" onClick={() => saveMemory(forgetMemoryItem(memory, "exam", exam.id))}>Forget</button>
                  </div>
                ))}
                {memory.corrections.map((c) => (
                  <div className="agent-learned-row" key={c.id}>
                    <span>Correction: {c.text}</span>
                    <button type="button" onClick={() => saveMemory(forgetMemoryItem(memory, "correction", c.id))}>Forget</button>
                  </div>
                ))}
                {memory.gaps.length > 0 && (
                  <p className="agent-note">
                    {countLabel(memory.gaps.length, "knowledge gap")} logged (Eddy said
                    don&rsquo;t-know) — count and dates only; your question text is not stored.
                  </p>
                )}
                <p className="agent-note">{countLabel(memory.feedback.length, "feedback rating")} remembered.</p>
                <button type="button" className="agent-forget-all"
                  onClick={() => {
                    const blob = new Blob([exportAgentMemory(memory)], { type: "application/json" });
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement("a");
                    link.href = url; link.download = "eddy-learned-patterns.json"; link.click();
                    URL.revokeObjectURL(url);
                  }}>
                  Download what Eddy has learned (JSON)
                </button>
                <button type="button" className="agent-forget-all"
                  onClick={() => saveMemory(forgetAllMemory(memory))}>
                  Forget everything Eddy has learned
                </button>
              </>
            </>
          </div>
        )}
      </div>

      {audit.length > 0 && (
        <details className="agent-audit">
          <summary>Eddy audit log ({countLabel(audit.length, "entry", "entries")}) — kind, counts, costs and approvals only; no topics, labels or document content</summary>
          <ul>
            {[...audit].slice(-12).reverse().map((entry) => (
              <li key={entry.id}>
                <span className="agent-audit-when">
                  {new Date(entry.at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
                </span>
                <span className="agent-audit-what">
                  <strong>{entry.action}</strong> · {entry.detail}
                  {(entry.costAssistant > 0 || entry.costDocument > 0) &&
                    <> · {entry.costAssistant} assistant + {entry.costDocument} document credits</>}
                </span>
                {entry.approval !== "not-needed" && (
                  <span className={`agent-audit-chip is-${entry.approval}`}>{entry.approval}</span>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
