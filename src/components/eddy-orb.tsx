"use client";

import { useId } from "react";

export type EddyState = "idle" | "thinking" | "done" | "escalation";

/**
 * Eddy, Colosseum's study agent: an original little orb character.
 * Pure SVG + CSS (see agent.css). Expressive states:
 *  - idle: gentle breathing, blinking eyes, slow orbiting spark
 *  - thinking: eyes look up, orbit spins faster
 *  - done: happy closed-eye arcs, gold check spark
 *  - escalation: raised brows, gold "your call" spark pulsing
 * Motion pauses when `paused` (panel open / offscreen / tab hidden)
 * and is fully still under prefers-reduced-motion.
 * Decorative — the button/panel around it carries the label.
 */
export function EddyOrb({
  size = 30,
  state = "idle",
  paused = false,
}: {
  size?: number;
  state?: EddyState;
  paused?: boolean;
}) {
  const gradientId = useId().replace(/[^a-zA-Z0-9]/g, "");
  const face = `eddy-face-${gradientId}`;
  return (
    <span
      className={`eddy-orb is-${state}${paused ? " is-paused" : ""}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
      data-eddy-state={state}
    >
      <svg viewBox="0 0 48 48" width={size} height={size} focusable="false">
        <defs>
          <radialGradient id={face} cx="35%" cy="28%" r="82%">
            <stop offset="0%" stopColor="#8fc79c" />
            <stop offset="52%" stopColor="#2e6b47" />
            <stop offset="100%" stopColor="#14351f" />
          </radialGradient>
        </defs>
        <g className="eddy-orb-body">
          <circle cx="24" cy="24" r="16.5" fill={`url(#${face})`} />
          <ellipse cx="17.5" cy="15.5" rx="6" ry="3.6" fill="#ffffff" opacity="0.3" transform="rotate(-24 17.5 15.5)" />
          <ellipse cx="14.8" cy="28.6" rx="2.7" ry="1.7" fill="#e9c46a" opacity="0.4" />
          <ellipse cx="33.2" cy="28.6" rx="2.7" ry="1.7" fill="#e9c46a" opacity="0.4" />
          {state === "escalation" && (
            <g stroke="#f4fbf2" strokeWidth="1.9" strokeLinecap="round" fill="none">
              <path d="M15.6 18.2 Q18.5 16.6 21.2 18" />
              <path d="M26.8 18 Q29.5 16.6 32.4 18.2" />
            </g>
          )}
          {state === "done" ? (
            <g stroke="#f4fbf2" strokeWidth="2.3" strokeLinecap="round" fill="none">
              <path d="M15.8 23.6 Q18.5 20.8 21.2 23.6" />
              <path d="M26.8 23.6 Q29.5 20.8 32.2 23.6" />
            </g>
          ) : (
            <g className="eddy-orb-eyes" fill="#f4fbf2">
              <circle cx="18.5" cy={state === "thinking" ? 21.4 : 23} r="2.45" />
              <circle cx="29.5" cy={state === "thinking" ? 21.4 : 23} r="2.45" />
              <circle cx="19.3" cy={state === "thinking" ? 20.6 : 22.2} r="0.85" fill="#14351f" opacity="0.55" />
              <circle cx="30.3" cy={state === "thinking" ? 20.6 : 22.2} r="0.85" fill="#14351f" opacity="0.55" />
            </g>
          )}
          {state === "thinking" ? (
            <circle cx="24" cy="30.4" r="1.9" fill="none" stroke="#f4fbf2" strokeWidth="2" />
          ) : state === "escalation" ? (
            <path d="M20 30.6 Q24 28.6 28 30.6" fill="none" stroke="#f4fbf2" strokeWidth="2.2" strokeLinecap="round" />
          ) : (
            <path
              d={state === "done" ? "M18.6 29 Q24 34.6 29.4 29" : "M19 29.5 Q24 33.5 29 29.5"}
              fill="none" stroke="#f4fbf2" strokeWidth="2.2" strokeLinecap="round"
            />
          )}
        </g>
        <g className="eddy-orb-orbit">
          <circle cx="24" cy="24" r="21.5" fill="none" stroke="currentColor" strokeWidth="1.1" strokeDasharray="2 5" opacity="0.5" />
          {state === "done" ? (
            <g className="eddy-orb-spark">
              <circle cx="45.5" cy="24" r="4.4" fill="#e9c46a" stroke="#14351f" strokeWidth="0.8" />
              <path d="M43.6 24.1 L45 25.5 L47.6 22.5" fill="none" stroke="#14351f" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </g>
          ) : state === "escalation" ? (
            <g className="eddy-orb-spark eddy-orb-spark-call">
              <circle cx="45.5" cy="24" r="4.4" fill="#e9c46a" stroke="#14351f" strokeWidth="0.8" />
              <path d="M45.5 21.6 V24.6" stroke="#14351f" strokeWidth="1.7" strokeLinecap="round" />
              <circle cx="45.5" cy="26.4" r="0.95" fill="#14351f" />
            </g>
          ) : (
            <circle className="eddy-orb-spark" cx="45.5" cy="24" r="2.6" fill="#e9c46a" stroke="#14351f" strokeWidth="0.8" />
          )}
        </g>
      </svg>
    </span>
  );
}
