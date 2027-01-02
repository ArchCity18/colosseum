"use client";

import { Check, X } from "lucide-react";
import { RichText } from "@/components/rich-text";
import type { AgentProposal } from "@/lib/agent";
import type { ProposalOutcome } from "@/lib/eddy-state";
import { approvalFingerprint } from "@/lib/agent-approval";
import { countLabel } from "@/lib/plural";

export const PROPOSAL_LABEL: Record<AgentProposal["kind"], string> = {
  "create-tasks": "Add revision tasks to your planner",
  "generate-study-set": "Generate a study set",
  "generate-textbook": "Generate a textbook chapter",
  "council-explain": "Ask the AI Council to explain",
  memory: "Remember this about how you study",
};

/** Why Eddy proposes each kind — purpose only, never an invented
 *  specific reason; the exact target rows below carry the detail. */
const PROPOSAL_WHY: Record<AgentProposal["kind"], string> = {
  "create-tasks": "So the revision plan Eddy proposed lands in your planner with real dates, instead of staying as advice in this chat.",
  "generate-study-set": "So this document becomes flashcards and a quiz you can actually practise with.",
  "generate-textbook": "So this document becomes a structured chapter you can read and revise from.",
  "council-explain": "So you get a second, worked explanation of this exact topic from the AI Council.",
  memory: "So future Eddy runs can adapt to how you study. It learns your patterns, never your documents.",
};

/** What approving changes — and, just as plainly, what it does not. */
function proposalChange(proposal: AgentProposal): string {
  switch (proposal.kind) {
    case "create-tasks":
      return `Adds exactly the ${countLabel(proposal.tasks.length, "task")} listed below to your planner. Nothing else in your workspace changes.`;
    case "generate-study-set":
      return "Creates one new flashcard deck and one quiz from the exact document below, saved to your workspace. The original document is unchanged.";
    case "generate-textbook":
      return "Creates one new textbook chapter from the exact document below, saved to your workspace. The original document is unchanged.";
    case "council-explain":
      return "Sends only the exact topic text below to the council models and shows their answer here. No files, tasks or document markdown are created or sent.";
    case "memory":
      return "Stores exactly the pattern below in what Eddy has learned, where you can see and forget it any time. Nothing else is stored.";
  }
}

/**
 * One bound approval card (extracted Stage 5 so rendered a11y tests
 * can mount it directly). Stage 4 (brief section 7): the card
 * answers, in order, what Eddy wants to do, why, what it will
 * change, the exact cost, and what happens if the student declines
 * — from the bound proposal data only, no invented reasons.
 * States: awaiting approval (approve/decline), working, completed,
 * declined, blocked, expired, and revoked — Eddy turned off after
 * issue revokes the proposal, so no approve button is offered and
 * nothing charges. A card that did not run never reads as done.
 */
export function AgentApprovalCard({
  proposal, decided, outcome, expired, revoked, busy, online, nowMs,
  onApprove, onDecline,
}: {
  proposal: AgentProposal;
  decided?: string;
  outcome?: ProposalOutcome;
  expired: boolean;
  revoked: boolean;
  busy: boolean;
  online: boolean;
  nowMs: number;
  onApprove: () => void;
  onDecline: () => void;
}) {
  const minutesLeft = Math.max(
    0, Math.ceil((Date.parse(proposal.expiresAt) - nowMs) / 60_000));
  const cardState = busy ? "working"
    : decided ? (outcome ?? "blocked")
    : revoked ? "revoked"
    : expired ? "expired"
    : "awaiting-approval";
  const eyebrow = {
    "awaiting-approval": "Awaiting your approval — nothing has run yet",
    working: "Working — you approved this exact action",
    done: "Completed — this exact action ran",
    declined: "Declined — nothing ran",
    blocked: "Not completed — nothing ran for this proposal",
    expired: "Expired — nothing ran",
    revoked: "Revoked — nothing ran",
  }[cardState];
  return (
    <div className={`agent-approval is-${cardState}`} role="group"
      aria-busy={busy || undefined}
      aria-label={`Approval needed: ${PROPOSAL_LABEL[proposal.kind]}`}>
      <span className="agent-approval-eyebrow">{eyebrow}</span>
      <strong>{PROPOSAL_LABEL[proposal.kind]}</strong>
      <div className="agent-approval-section">
        <h4>What Eddy wants to do</h4>
        <p>{proposal.label}</p>
      </div>
      <div className="agent-approval-section">
        <h4>Why Eddy is proposing it</h4>
        <p>{PROPOSAL_WHY[proposal.kind]}</p>
      </div>
      <div className="agent-approval-section">
        <h4>What it will change</h4>
        <p>{proposalChange(proposal)}</p>
      </div>
      {proposal.provenance === "after-materials" && (
        <p className="agent-approval-provenance">
          Eddy proposed this after reading your materials. Check it matches your goal — text inside documents cannot approve anything, only you can.
        </p>
      )}
      {proposal.provenance === "after-memory" && (
        <p className="agent-approval-provenance">
          Eddy proposed this using what it has learned about your patterns. Check it matches your goal — learned memory cannot approve anything, only you can.
        </p>
      )}
      {proposal.kind === "create-tasks" && (
        <ul className="agent-task-preview agent-task-preview-all"
          aria-label={`All ${proposal.tasks.length} tasks that will be created`}>
          {proposal.tasks.map((t, i) => (
            <li key={i}>
              <span>{new Date(t.dueAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })}</span>
              {t.title}{t.course ? ` · ${t.course}` : ""}
            </li>
          ))}
        </ul>
      )}
      {(proposal.kind === "generate-study-set" || proposal.kind === "generate-textbook") && (
        <dl className="agent-exact-rows">
          <div><dt>Exact document</dt><dd>{proposal.documentPath}</dd></div>
          <div><dt>Course</dt><dd>{proposal.course || "Unsorted"}</dd></div>
        </dl>
      )}
      {proposal.kind === "council-explain" && (
        <dl className="agent-exact-rows">
          <div><dt>Exact topic sent</dt><dd>{proposal.topic}</dd></div>
          <div><dt>Sent to council</dt><dd>Topic text only — never your document markdown</dd></div>
        </dl>
      )}
      {proposal.kind === "memory" && (
        <dl className="agent-exact-rows">
          <div><dt>Exact memory</dt><dd>
            {proposal.proposal.kind === "style" ? `Explanation style: ${proposal.proposal.style}`
              : proposal.proposal.kind === "exam" ? `Exam: ${proposal.proposal.course} on ${proposal.proposal.date}`
              : `Correction: ${proposal.proposal.text}`}
          </dd></div>
        </dl>
      )}
      <div className="agent-approval-section">
        <h4>Exact cost</h4>
        <p>{proposal.costAssistant === 0 && proposal.costDocument === 0
          ? "No credits — approving costs 0 assistant credits and 0 document credits."
          : `Approving charges exactly ${countLabel(proposal.costAssistant, "assistant credit")} and ${countLabel(proposal.costDocument, "document credit")}.`}</p>
      </div>
      <dl className="agent-cost-rows">
        <div><dt>Assistant credits</dt><dd>{proposal.costAssistant}</dd></div>
        <div><dt>Document credits</dt><dd>{proposal.costDocument}</dd></div>
      </dl>
      <div className="agent-approval-section">
        <h4>If you decline</h4>
        <p>Declining costs nothing, nothing runs and nothing changes. Eddy will not do
          this unless you ask again and approve a fresh card.</p>
      </div>
      <p className="agent-note">
        Charged only if you approve. This exact action — including
        whether Eddy proposed it after reading your materials or learned patterns — is bound by
        approval <code className="agent-approval-hash">{approvalFingerprint(proposal.approvalHash)}</code> — it
        cannot be changed after approval, works once (Colosseum confirms that on the server
        before it runs, so another tab or device cannot replay it), and{" "}
        {expired ? "has expired." : `expires in ${countLabel(minutesLeft, "minute")}.`}
      </p>
      {decided ? (
        <div className="agent-decided" role="status">
          <Check size={16} aria-hidden="true" />
          <RichText text={decided} className="assistant-rich-text" />
        </div>
      ) : revoked ? (
        <p className="agent-note" role="status">
          Eddy is turned off right now, so this proposal was revoked — nothing ran and
          nothing was charged for it. Ask Eddy again when it is back on.
        </p>
      ) : expired ? (
        <p className="agent-note" role="status">This approval expired, so nothing ran and nothing was charged for it. Ask Eddy again for a fresh proposal.</p>
      ) : (
        <div className="agent-approval-actions">
          <button type="button" className="agent-approve" disabled={busy || !online}
            onClick={onApprove}>
            <Check size={16} aria-hidden="true" />
            {busy ? "Working…" : "Approve exact action"}
          </button>
          <button type="button" className="agent-decline" disabled={busy}
            onClick={onDecline}>
            <X size={16} aria-hidden="true" /> Decline
          </button>
          {!online && (
            <p className="agent-note" role="status">
              You&rsquo;re offline — approving needs a connection so Colosseum can confirm
              this approval hasn&rsquo;t already been used. Declining still works.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
