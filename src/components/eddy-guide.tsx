"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, X } from "lucide-react";
import { EddyOrb } from "@/components/eddy-orb";
import { useFocusTrap } from "@/components/use-focus-trap";
import {
  GUIDE_STEPS,
  decideGuidePresentation,
  guideStateFor,
  workspaceHasStudyContent,
  type GuideStatus,
} from "@/lib/eddy-guide";
import {
  WORKSPACE_EVENT,
  activeWorkspaceUserId,
  readWorkspace,
  writeWorkspace,
} from "@/lib/local-workspace";

/** Replay entry points (Ask Eddy panel, Help, Settings) dispatch this. */
export const SHOW_GUIDE_EVENT = "colosseum:show-guide";

type Mode = "hidden" | "offer" | "tour";

/**
 * Eddy's welcome tour. New students (empty workspace, never seen
 * it) get the introduction on the dashboard; existing students get
 * one gentle offer card, never a forced overlay; anyone can replay
 * it from Ask Eddy, Help or Settings. Completion/dismissal is
 * remembered per account in the synced guideState section.
 */
export function EddyGuide() {
  const pathname = usePathname();
  const [mode, setMode] = useState<Mode>("hidden");
  const [step, setStep] = useState(0);
  const [spot, setSpot] = useState<{ top: number; left: number; width: number; height: number } | null>(null);
  const decidedFor = useRef<string | null>(null);
  const current = GUIDE_STEPS[step];
  const last = step === GUIDE_STEPS.length - 1;

  const persist = useCallback((status: GuideStatus) => {
    const data = readWorkspace();
    writeWorkspace({ ...data, guideState: guideStateFor(status) });
  }, []);

  const openTour = useCallback(() => {
    setStep(0);
    setMode("tour");
  }, []);

  // Replay from anywhere in the signed-in app, plus ?guide=1 links
  // from public Help (which renders without the workspace chrome).
  useEffect(() => {
    const onShow = () => openTour();
    window.addEventListener(SHOW_GUIDE_EVENT, onShow);
    if (new URLSearchParams(window.location.search).get("guide") === "1") {
      window.setTimeout(openTour, 0);
      const url = new URL(window.location.href);
      url.searchParams.delete("guide");
      window.history.replaceState(null, "", url.toString());
    }
    return () => window.removeEventListener(SHOW_GUIDE_EVENT, onShow);
  }, [openTour]);

  // First-run decision, dashboard only. Delayed and re-checked so a
  // returning student on a new device is not mistaken for brand-new
  // before their workspace syncs down.
  useEffect(() => {
    if (pathname !== "/" || mode !== "hidden") return;
    const timer = window.setTimeout(() => {
      const userId = activeWorkspaceUserId();
      if (!userId || decidedFor.current === userId) return;
      const data = readWorkspace();
      const decision = decideGuidePresentation(
        data.guideState,
        workspaceHasStudyContent(data),
      );
      decidedFor.current = userId;
      if (decision === "tour") openTour();
      else if (decision === "offer") setMode("offer");
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [pathname, mode, openTour]);

  // Account switch: forget the decision so the next account gets
  // its own first-run treatment.
  useEffect(() => {
    const onWorkspace = () => {
      if (decidedFor.current && decidedFor.current !== activeWorkspaceUserId()) {
        decidedFor.current = null;
        setMode("hidden");
      }
    };
    window.addEventListener(WORKSPACE_EVENT, onWorkspace);
    return () => window.removeEventListener(WORKSPACE_EVENT, onWorkspace);
  }, []);

  const finish = useCallback(
    (status: GuideStatus) => {
      persist(status);
      setMode("hidden");
      setSpot(null);
    },
    [persist],
  );

  const dialogRef = useFocusTrap<HTMLDivElement>(mode === "tour", () => finish("dismissed"));

  // Spotlight the real navigation target for this step, when one is
  // visible at this viewport. On phones the sidebar is hidden, so
  // steps without a visible target simply centre the card.
  useEffect(() => {
    if (mode !== "tour" || !current.target) return;
    const measure = () => {
      const candidates = document.querySelectorAll<HTMLElement>(
        `[data-guide="${current.target}"]`,
      );
      const visible = Array.from(candidates).find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && el.offsetParent !== null;
      });
      if (!visible) {
        setSpot(null);
        return;
      }
      visible.scrollIntoView({ block: "nearest", behavior: "smooth" });
      const rect = visible.getBoundingClientRect();
      setSpot({
        top: rect.top - 6,
        left: rect.left - 6,
        width: rect.width + 12,
        height: rect.height + 12,
      });
    };
    const raf = window.requestAnimationFrame(measure);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [mode, current]);

  // Arrow keys walk the tour; Escape is handled by the focus trap.
  useEffect(() => {
    if (mode !== "tour") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "ArrowRight") {
        event.preventDefault();
        if (last) finish("completed");
        else setStep((value) => Math.min(value + 1, GUIDE_STEPS.length - 1));
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        setStep((value) => Math.max(value - 1, 0));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, last, finish]);

  if (mode === "hidden") return null;

  if (mode === "offer") {
    return createPortal(
      <div className="eddy-guide-offer" role="status">
        <EddyOrb size={40} />
        <div className="eddy-guide-offer-copy">
          <strong>Hello, this is Eddy.</strong>
          <span>
            Students told us navigation can be confusing, so I made a one-minute
            tour of where everything lives. Want it?
          </span>
        </div>
        <div className="eddy-guide-offer-actions">
          <button
            type="button"
            className="button button-primary"
            onClick={() => {
              persist("offered");
              openTour();
            }}
          >
            Show me around
          </button>
          <button
            type="button"
            className="button button-secondary"
            onClick={() => finish("dismissed")}
          >
            No thanks
          </button>
        </div>
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div className="eddy-guide-backdrop">
      {spot && current.target && (
        <div
          className="eddy-guide-spotlight"
          aria-hidden="true"
          style={{ top: spot.top, left: spot.left, width: spot.width, height: spot.height }}
        />
      )}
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
          <EddyOrb size={44} state={last ? "done" : "idle"} />
          <div>
            <p className="eddy-guide-eyebrow">
              Eddy&rsquo;s tour · step {step + 1} of {GUIDE_STEPS.length}
            </p>
            <h2 id="eddy-guide-title">{current.title}</h2>
          </div>
          <button
            type="button"
            className="icon-button eddy-guide-close"
            aria-label="Close the tour"
            onClick={() => finish("dismissed")}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <p id="eddy-guide-body" className="eddy-guide-body" aria-live="polite">
          {current.body}
        </p>
        {current.href && current.hrefLabel && (
          <Link
            href={current.href}
            className="eddy-guide-link"
            onClick={() => finish("completed")}
          >
            {current.hrefLabel} <ArrowRight size={14} aria-hidden="true" />
          </Link>
        )}
        <div
          className="eddy-guide-progress"
          role="progressbar"
          aria-valuemin={1}
          aria-valuemax={GUIDE_STEPS.length}
          aria-valuenow={step + 1}
          aria-label={`Tour progress: step ${step + 1} of ${GUIDE_STEPS.length}`}
        >
          <span style={{ width: `${((step + 1) / GUIDE_STEPS.length) * 100}%` }} />
        </div>
        <div className="eddy-guide-actions">
          <button
            type="button"
            className="eddy-guide-skip"
            onClick={() => finish("dismissed")}
          >
            Skip tour
          </button>
          <div className="eddy-guide-nav">
            <button
              type="button"
              className="button button-secondary"
              disabled={step === 0}
              onClick={() => setStep((value) => Math.max(value - 1, 0))}
            >
              <ArrowLeft size={15} aria-hidden="true" /> Back
            </button>
            {last ? (
              <button
                type="button"
                className="button button-primary"
                data-autofocus
                onClick={() => finish("completed")}
              >
                Start studying
              </button>
            ) : (
              <button
                type="button"
                className="button button-primary"
                data-autofocus
                onClick={() => setStep((value) => Math.min(value + 1, GUIDE_STEPS.length - 1))}
              >
                Next <ArrowRight size={15} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
        <p className="eddy-guide-footnote">
          Replay anytime from Ask Eddy, Help or Settings — “Show me around”.
        </p>
      </div>
    </div>,
    document.body,
  );
}
