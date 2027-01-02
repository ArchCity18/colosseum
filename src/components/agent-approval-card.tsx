"use client";

import { Check, X } from "lucide-react";
import { RichText } from "@/components/rich-text";
import type { AgentProposal } from "@/lib/agent";
import { approvalFingerprint } from "@/lib/agent-approval";
import { countLabel } from "@/lib/plural";

export const PROPOSAL_LABEL: Record<AgentProposal["kind"], string> = {
  "create-tasks": "Add revision tasks to your planner",
  "generate-study-set": "Generate a study set",
  "generate-textbook": "Generate a textbook chapter",
  "council-explain": "Ask the AI Council to explain",
  memory: "Remember this about how you study",
};

/**
 * One bound approval card (extracted Stage 5 so rendered a11y tests
 * can mount it directly). States: live (approve/decline), decided,
 * expired, and revoked — Eddy turned off after issue revokes the
 * proposal, so no approve button is offered and nothing charges.
 */
export function AgentApprovalCard({
  proposal, decided, expired, revoked, busy, online, nowMs,
  onApprove, onDecline,
}: {
  proposal: AgentProposal;
  decided?: string;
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
  return (
    <div className="agent-approval" role="group"
      aria-label={`Approval needed: ${PROPOSAL_LABEL[proposal.kind]}`}>
      <span className="agent-approval-eyebrow">Approval needed — nothing runs until you say so</span>
      <strong>{PROPOSAL_LABEL[proposal.kind]}</strong>
      <p>{proposal.label}</p>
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
      <dl className="agent-cost-rows">
        <div><dt>Assistant credits</dt><dd>{proposal.costAssistant}</dd></div>
        <div><dt>Document credits</dt><dd>{proposal.costDocument}</dd></div>
      </dl>
      <p className="agent-note">
        Charged only if you approve. Declining costs nothing. This exact action — including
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
