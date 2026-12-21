"use client";

import { useState } from "react";
import { ChevronDown, Scale } from "lucide-react";
import { RichText } from "@/components/rich-text";
import { CONFIDENCE_LABELS, type CouncilInfo } from "@/lib/council";

/**
 * Council verdict furniture under an assistant answer: confidence badge,
 * incomplete notice, and a collapsed "How they differed" panel with the
 * agreement list, difference rows, and each member's full answer.
 * Split verdicts are shown honestly, never smoothed over.
 */
export function CouncilPanel({ council, defaultOpen = false }: { council: CouncilInfo; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const [activeMember, setActiveMember] = useState(0);
  const member = council.members[Math.min(activeMember, council.members.length - 1)];

  return (
    <div className="council-panel">
      <div className="council-panel-head">
        <span className="council-badge">
          <Scale size={13} /> AI Council
          {council.substituted ? " · Qwen stepped in as a member" : ""}
        </span>
        {council.confidence && (
          <span className={`council-confidence ${council.confidence}`}>
            {CONFIDENCE_LABELS[council.confidence]}
          </span>
        )}
        <span className="council-credits">
          {council.creditsCharged} credit{council.creditsCharged === 1 ? "" : "s"}
        </span>
      </div>
      <p className="council-roles">
        {council.members.map((m) => `${m.label} · member`).join("  ·  ")}
        {council.judgedBy ? `  ·  ${council.judgedBy} · judge` : ""}
      </p>
      {council.notices?.map((notice, index) => (
        <p className="council-incomplete" key={index}>{notice}</p>
      ))}
      {council.incomplete && <p className="council-incomplete">{council.incomplete}</p>}
      <button
        type="button"
        className="council-toggle"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        How they differed
        <ChevronDown size={14} className={open ? "council-chevron open" : "council-chevron"} />
      </button>
      {open && (
        <div className="council-detail">
          {council.agreement.length > 0 && (
            <div className="council-section">
              <strong>Where they agreed</strong>
              <ul>
                {council.agreement.map((point, index) => (
                  <li key={index}>{point}</li>
                ))}
              </ul>
            </div>
          )}
          {council.differences.length > 0 && (
            <div className="council-section">
              <strong>Differences</strong>
              {council.differences.map((difference, index) => (
                <div className="council-difference" key={index}>
                  <p className="council-difference-topic">{difference.topic}</p>
                  {difference.views.map((view, viewIndex) => (
                    <p key={viewIndex}>
                      <span className="council-view-member">{view.member}:</span> {view.view}
                    </p>
                  ))}
                  <p className="council-resolution">Resolution: {difference.resolution}</p>
                </div>
              ))}
            </div>
          )}
          {council.agreement.length === 0 && council.differences.length === 0 && (
            <p className="council-empty">No comparison was produced — read the models’ answers yourself below.</p>
          )}
          <div className="council-members">
            <div className="council-member-tabs" role="tablist" aria-label="Council member answers">
              {council.members.map((entry, index) => (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  aria-selected={index === activeMember}
                  className={index === activeMember ? "active" : ""}
                  onClick={() => setActiveMember(index)}
                >
                  {entry.label}
                </button>
              ))}
            </div>
            {member && (
              <div className="council-member-answer">
                <RichText text={member.answer} className="assistant-rich-text" />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
