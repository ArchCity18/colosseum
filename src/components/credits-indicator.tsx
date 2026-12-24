"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  formatCreditsLine,
  parseAiCreditsStatus,
  type AiCreditsStatus,
  type AiFeature,
} from "@/lib/ai-credits";

export type CreditsState =
  | { kind: "loading" }
  | { kind: "ready"; status: AiCreditsStatus }
  | { kind: "unavailable" };

/**
 * Live remaining-credits status for one feature. Fetches on mount; call
 * refresh() after anything that spends credits. A failed read is reported
 * as unavailable — numbers are never guessed client-side.
 */
export function useAiCredits(feature: AiFeature) {
  const [state, setState] = useState<CreditsState>({ kind: "loading" });
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch(`/api/ai-credits?feature=${feature}`, { cache: "no-store" });
      if (!response.ok) throw new Error("unavailable");
      const status = parseAiCreditsStatus(await response.json().catch(() => null));
      if (!mounted.current) return;
      setState(status && status.feature === feature ? { kind: "ready", status } : { kind: "unavailable" });
    } catch {
      if (mounted.current) setState({ kind: "unavailable" });
    }
  }, [feature]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- credit status is external server state
    void refresh();
  }, [refresh]);

  return { state, refresh };
}

/** "9 of 12 PDF credits left · resets 04:00 · in 23 min", or an honest fallback. */
export function CreditsIndicator({ state, label }: { state: CreditsState; label: string }) {
  if (state.kind === "loading") {
    return <p className="credits-indicator" role="status">Checking your {label} credits…</p>;
  }
  if (state.kind === "unavailable") {
    return <p className="credits-indicator" role="status">{label} credit status unavailable right now — generation still works; the hourly limit applies as usual.</p>;
  }
  const { status } = state;
  return (
    <p className={`credits-indicator${status.remaining === 0 ? " is-empty" : ""}`} role="status">
      {formatCreditsLine(status, label)}
      {status.remaining === 0 ? " — new generations wait for the reset; library uploads still work." : ""}
    </p>
  );
}
