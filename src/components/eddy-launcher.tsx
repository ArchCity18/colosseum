"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { AgentPanel } from "@/components/agent-panel";
import { EddyOrb } from "@/components/eddy-orb";
import { useProgramme } from "@/components/programme-select";

/**
 * "Ask Eddy" top-bar button, present on every signed-in route.
 * Opens the same Eddy agent panel used in the study assistant
 * (no duplicated logic) in a drawer below modal z-index.
 * Closing (button, scrim, Escape) returns focus to the button.
 */
export function EddyLauncher() {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [online, setOnline] = useState(true);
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

  const close = useCallback(() => {
    setOpen(false);
    buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
      if (event.key === "Tab" && drawerRef.current) {
        const focusable = drawerRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), a[href], summary, [tabindex]:not([tabindex="-1"])'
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

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="eddy-launch"
        aria-label="Ask Eddy"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="eddy-drawer"
        title="Ask Eddy — inspects your materials, proposes a plan, acts only after your approval (2 assistant credits per run)"
        onClick={() => {
          setMounted(true);
          setOpen(true);
        }}
      >
        <EddyOrb size={30} />
        <span className="eddy-launch-label">Ask Eddy</span>
        <span className="eddy-launch-label-short" aria-hidden="true">Eddy</span>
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
                <EddyOrb size={34} /> Eddy
                <small>Your Colosseum study agent</small>
              </span>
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
              <AgentPanel online={online} programme={programme ?? null} onCreditsChanged={() => undefined} />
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
