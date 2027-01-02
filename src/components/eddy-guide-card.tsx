"use client";

import Link from "next/link";
import type { RefObject } from "react";
import { ArrowLeft, ArrowRight, X } from "lucide-react";
import { EddyOrb } from "@/components/eddy-orb";
import { EddyGuideVisual } from "@/components/eddy-guide-visual";
import type { GuideStep } from "@/lib/eddy-guide";

/**
 * Presentational tour card (extracted Stage 5 so rendered a11y
 * tests can mount every step directly). Focus trap, spotlight and
 * state stay in EddyGuide; this renders dialog semantics, the
 * autofocus title, progressbar and 44px+ controls.
 */
export function EddyGuideCard({
  current, step, totalSteps, sectionLabel, dialogRef,
  onClose, onSkip, onBack, onNext, onFinish,
}: {
  current: GuideStep;
  step: number;
  totalSteps: number;
  /** Section mini-guide label, or null for the main tour. */
  sectionLabel: string | null;
  dialogRef?: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onSkip: () => void;
  onBack: () => void;
  onNext: () => void;
  onFinish: () => void;
}) {
  const last = step >= totalSteps - 1;
  return (
    <div
      ref={dialogRef}
      className="eddy-guide-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby="eddy-guide-title"
      aria-describedby="eddy-guide-body"
      tabIndex={-1}
    >
      <div className="eddy-guide-head">
        <EddyOrb size={44} state={last ? "completed" : "idle"} />
        <div>
          <p className="eddy-guide-eyebrow">
            {sectionLabel ? `Eddy guide · ${sectionLabel}` : "Eddy’s tour"}{" "}
            · step {step + 1} of {totalSteps}
          </p>
          <h2 id="eddy-guide-title" tabIndex={-1} data-autofocus>{current.title}</h2>
        </div>
        <button
          type="button"
          className="icon-button eddy-guide-close"
          aria-label="Close the tour"
          onClick={onClose}
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <EddyGuideVisual key={current.id} stepId={current.visual ?? current.id} />
      <p id="eddy-guide-body" className="eddy-guide-body" aria-live="polite">
        {current.body}
      </p>
      {current.href && current.hrefLabel && (
        <Link href={current.href} className="eddy-guide-link" onClick={onFinish}>
          {current.hrefLabel} <ArrowRight size={14} aria-hidden="true" />
        </Link>
      )}
      <div
        className="eddy-guide-progress"
        role="progressbar"
        aria-valuemin={1}
        aria-valuemax={totalSteps}
        aria-valuenow={step + 1}
        aria-label={`Tour progress: step ${step + 1} of ${totalSteps}`}
      >
        <span style={{ width: `${((step + 1) / totalSteps) * 100}%` }} />
      </div>
      <div className="eddy-guide-actions">
        <button type="button" className="eddy-guide-skip" onClick={onSkip}>
          Skip tour
        </button>
        <div className="eddy-guide-nav">
          <button
            type="button"
            className="button button-secondary"
            disabled={step === 0}
            onClick={onBack}
          >
            <ArrowLeft size={15} aria-hidden="true" /> Back
          </button>
          {last ? (
            <button type="button" className="button button-primary" onClick={onFinish}>
              {sectionLabel ? "Got it" : "Start studying"}
            </button>
          ) : (
            <button type="button" className="button button-primary" onClick={onNext}>
              Next <ArrowRight size={15} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
      <p className="eddy-guide-footnote">
        {sectionLabel
          ? "Replay anytime with the Eddy guide button on this page."
          : "Replay anytime from Ask Eddy, Help or Settings — “Show me around”."}
      </p>
    </div>
  );
}
