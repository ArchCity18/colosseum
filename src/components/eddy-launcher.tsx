"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { AgentPanel } from "@/components/agent-panel";
import { EddyOrb } from "@/components/eddy-orb";
import { EDDY_STATE_COPY, type EddyState } from "@/lib/eddy-state";
import { useProgramme } from "@/components/programme-select";
import { SHOW_GUIDE_EVENT } from "@/components/eddy-guide";

/**
 * "Ask Eddy" top-bar button, present on every signed-in route.
 * Opens the same Eddy agent panel used in the study assistant
 * (no duplicated logic) in a drawer below modal z-index.
 * The orb mirrors Eddy's live state; its motion pauses while the
 * panel is open, while offscreen, and while the tab is hidden.
 * Closing (button, scrim, Escape) returns focus to the button.
 */
export function EddyLauncher() {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [online, setOnline] = useState(true);
  const [eddyState, setEddyState] = useState<EddyState>("idle");
  const [visible, setVisible] = useState(true);
  const [tabHidden, setTabHidden] = useState(false);
  const [programme] = useProgramme();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    update();
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  // Pause the orb when it scrolls out of view or the tab is hidden —
  // a character nobody can see should not burn frames.
  useEffect(() => {
    const button = buttonRef.current;
    let observer: IntersectionObserver | null = null;
    if (button && "IntersectionObserver" in window) {
      observer = new IntersectionObserver(
        (entries) => setVisible(entries[0]?.isIntersecting ?? true),
        { threshold: 0.1 }
      );
      observer.observe(button);
    }
    const onVisibility = () => setTabHidden(document.hidden);
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const close = useCallback(() => {
    // One state drives button, orb, header and live region: closing
    // never resets it, or the button would claim idle while the
    // panel still shows completed/failed/awaiting. It changes only
    // when Eddy really changes state.
    setOpen(false);
    buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    // Land on the composer for pointer-fine devices; on touch, focus
    // the close button so the keyboard does not jump up uninvited.
    const composer = drawerRef.current?.querySelector<HTMLElement>(".agent-composer-input");
    if (composer && window.matchMedia("(pointer: fine)").matches) composer.focus();
    else closeRef.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
      if (event.key === "Tab" && drawerRef.current) {
        const focusable = drawerRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], summary, [tabindex]:not([tabindex="-1"])'
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, close]);

  const orbPaused = open || !visible || tabHidden;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`eddy-launch is-${eddyState}`}
        data-guide="ask-eddy"
        aria-label={eddyState === "idle" ? "Ask Eddy" : `Ask Eddy — ${EDDY_STATE_COPY[eddyState].label.toLowerCase()}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="eddy-drawer"
        title="Ask Eddy — inspects your materials, proposes a plan, acts only after your approval (2 assistant credits per run)"
        onClick={() => {
          setMounted(true);
          setOpen(true);
        }}
      >
        <EddyOrb size={30} state={eddyState} paused={orbPaused} />
        <span className="eddy-launch-label">Ask Eddy</span>
        <span className="eddy-launch-label-short" aria-hidden="true">Eddy</span>
        {(eddyState === "awaiting-approval" || eddyState === "needs-intervention" ||
          eddyState === "failed") && (
          <span className={`eddy-launch-dot is-${eddyState}`} aria-hidden="true" />
        )}
      </button>

      {mounted && createPortal(
        <>
          <button
            type="button"
            className={`eddy-scrim ${open ? "is-open" : ""}`}
            aria-label="Close Eddy"
            tabIndex={-1}
            hidden={!open}
            onClick={close}
          />
          <div
            ref={drawerRef}
            id="eddy-drawer"
            className={`eddy-drawer ${open ? "is-open" : ""}`}
            role="dialog"
            aria-modal="true"
            aria-label="Ask Eddy"
            hidden={!open}
          >
            <div className="eddy-drawer-head">
              <span className="eddy-drawer-title">
                <EddyOrb size={38} state={eddyState} paused={tabHidden} />
                <span className="eddy-drawer-name">
                  Eddy
                  <small role="status">{online ? EDDY_STATE_COPY[eddyState].header : "Offline — your materials stay readable"}</small>
                </span>
              </span>
              <button
                type="button"
                className="eddy-drawer-guide"
                onClick={() => {
                  close();
                  window.dispatchEvent(new CustomEvent(SHOW_GUIDE_EVENT));
                }}
              >
                Show me around
              </button>
              <button
                ref={closeRef}
                type="button"
                className="eddy-drawer-close"
                aria-label="Close Eddy"
                onClick={close}
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>
            <div className="eddy-drawer-body">
              <AgentPanel
                online={online}
                programme={programme ?? null}
                onCreditsChanged={() => undefined}
                onStateChange={setEddyState}
                inDrawer
              />
            </div>
          </div>
        </>,
        // Portal: the topbar's backdrop-filter would otherwise become
        // the containing block for the fixed drawer and collapse it.
        document.body
      )}
    </>
  );
}
