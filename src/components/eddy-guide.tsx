"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, CircleHelp, X } from "lucide-react";
import { EddyOrb } from "@/components/eddy-orb";
import { EddyGuideVisual } from "@/components/eddy-guide-visual";
import { useFocusTrap } from "@/components/use-focus-trap";
import {
  GUIDE_STEPS,
  decideGuidePresentation,
  decideSectionGuide,
  guideStateFor,
  guideStateWithSection,
  sectionGuideForPath,
  workspaceHasStudyContent,
  type GuideStatus,
  type SectionGuide,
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
type ActiveGuide = { kind: "main" } | { kind: "section"; guide: SectionGuide };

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
  const mounted = useSyncExternalStore(
    () => () => undefined,
    () => true,
    () => false,
  );
  const [active, setActive] = useState<ActiveGuide>({ kind: "main" });
  const [step, setStep] = useState(0);
  const [spot, setSpot] = useState<{ top: number; left: number; width: number; height: number } | null>(null);
  const decidedFor = useRef<string | null>(null);
  const decidedSections = useRef<Set<string>>(new Set());
  const steps = active.kind === "section" ? active.guide.steps : GUIDE_STEPS;
  const current = steps[Math.min(step, steps.length - 1)];
  const last = step >= steps.length - 1;
  const sectionGuide = sectionGuideForPath(pathname);

  const persist = useCallback(
    (status: GuideStatus) => {
      const data = readWorkspace();
      writeWorkspace({
        ...data,
        guideState:
          active.kind === "section"
            ? guideStateWithSection(data.guideState, active.guide.id, status)
            : guideStateFor(status, new Date(), data.guideState),
      });
    },
    [active],
  );

  const openTour = useCallback((guide: ActiveGuide = { kind: "main" }) => {
    setActive(guide);
    setStep(0);
    setSpot(null);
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
  }, [openTour, pathname]);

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
      else if (decision === "offer") {
        // Record the offer when shown so ignoring it does not nag
        // on every reload; replay stays available.
        writeWorkspace({ ...data, guideState: guideStateFor("offered", new Date(), data.guideState) });
        setMode("offer");
      }
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [pathname, mode, openTour]);

  // Contextual section guide: first open of a section offers its
  // own mini-tour once; existing students get the same gentle offer.
  useEffect(() => {
    if (!sectionGuide || mode !== "hidden") return;
    const timer = window.setTimeout(() => {
      const userId = activeWorkspaceUserId();
      if (!userId) return;
      const key = `${userId}:${sectionGuide.id}`;
      if (decidedSections.current.has(key)) return;
      decidedSections.current.add(key);
      const data = readWorkspace();
      if (decideSectionGuide(data.guideState, sectionGuide.id) === "offer") {
        writeWorkspace({ ...data, guideState: guideStateWithSection(data.guideState, sectionGuide.id, "offered") });
        setActive({ kind: "section", guide: sectionGuide });
        setMode("offer");
      }
    }, 1600);
    return () => window.clearTimeout(timer);
  }, [sectionGuide, mode]);

  // Account switch: forget the decision so the next account gets
  // its own first-run treatment.
  useEffect(() => {
    const onWorkspace = () => {
      if (decidedFor.current && decidedFor.current !== activeWorkspaceUserId()) {
        decidedFor.current = null;
        decidedSections.current.clear();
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
      const inViewport = (rect: DOMRect) =>
        rect.width > 0 && rect.height > 0 &&
        rect.bottom > 0 && rect.right > 0 &&
        rect.top < window.innerHeight && rect.left < window.innerWidth;
      const visible = Array.from(candidates).find((el) =>
        inViewport(el.getBoundingClientRect()),
      );
      if (!visible) {
        setSpot(null);
        return;
      }
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      visible.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
      const rect = visible.getBoundingClientRect();
      if (!inViewport(rect)) { setSpot(null); return; }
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
        else setStep((value) => Math.min(value + 1, steps.length - 1));
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        setStep((value) => Math.max(value - 1, 0));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, last, finish, steps.length]);

  if (mode === "hidden") {
    if (!sectionGuide || !mounted) return null;
    return createPortal(
      <button
        type="button"
        className="eddy-guide-replay"
        aria-label={`Eddy guide for ${sectionGuide.label}`}
        onClick={() => openTour({ kind: "section", guide: sectionGuide })}
      >
        <CircleHelp size={17} aria-hidden="true" /> Eddy guide
      </button>,
      document.body,
    );
  }

  if (mode === "offer") {
    return createPortal(
      <div className="eddy-guide-offer" role="region" aria-label="Eddy guide offer">
        <EddyOrb size={40} />
        <div className="eddy-guide-offer-copy">
          <strong>Hello, this is Eddy.</strong>
          <span>
            {active.kind === "section"
              ? `First time in ${active.guide.label}? I can show you what to press here in under a minute.`
              : "Students told us navigation can be confusing, so I made a one-minute tour of where everything lives. Want it?"}
          </span>
        </div>
        <button type="button" className="icon-button eddy-guide-offer-close" aria-label="Dismiss Eddy guide offer" onClick={() => finish("dismissed")}><X size={18} aria-hidden="true" /></button>
        <div className="eddy-guide-offer-actions">
          <button
            type="button"
            className="button button-primary"
            onClick={() => {
              persist("offered");
              openTour(active);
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
              {active.kind === "section"
                ? `Eddy guide · ${active.guide.label}`
                : "Eddy’s tour"}{" "}
              · step {step + 1} of {steps.length}
            </p>
            <h2 id="eddy-guide-title" tabIndex={-1} data-autofocus>{current.title}</h2>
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
        <EddyGuideVisual key={current.id} stepId={current.visual ?? current.id} />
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
          aria-valuemax={steps.length}
          aria-valuenow={step + 1}
          aria-label={`Tour progress: step ${step + 1} of ${steps.length}`}
        >
          <span style={{ width: `${((step + 1) / steps.length) * 100}%` }} />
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
                onClick={() => finish("completed")}
              >
                {active.kind === "section" ? "Got it" : "Start studying"}
              </button>
            ) : (
              <button
                type="button"
                className="button button-primary"
                onClick={() => setStep((value) => Math.min(value + 1, steps.length - 1))}
              >
                Next <ArrowRight size={15} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
        <p className="eddy-guide-footnote">
          {active.kind === "section"
            ? "Replay anytime with the Eddy guide button on this page."
            : "Replay anytime from Ask Eddy, Help or Settings — “Show me around”."}
        </p>
      </div>
    </div>,
    document.body,
  );
}
