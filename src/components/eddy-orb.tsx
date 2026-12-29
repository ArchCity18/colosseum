/**
 * Eddy, Colosseum's study agent: an original little orb face.
 * Pure SVG + CSS (see agent.css): gentle breathing, blinking eyes and
 * an orbiting spark. Fully still under prefers-reduced-motion.
 * Decorative — the button/panel around it carries the label.
 */
export function EddyOrb({ size = 30 }: { size?: number }) {
  return (
    <span className="eddy-orb" style={{ width: size, height: size }} aria-hidden="true">
      <svg viewBox="0 0 48 48" width={size} height={size} focusable="false">
        <defs>
          <radialGradient id="eddy-orb-face" cx="35%" cy="30%" r="80%">
            <stop offset="0%" stopColor="#7fb98e" />
            <stop offset="55%" stopColor="#2e6b47" />
            <stop offset="100%" stopColor="#173d28" />
          </radialGradient>
        </defs>
        <circle className="eddy-orb-body" cx="24" cy="24" r="17" fill="url(#eddy-orb-face)" />
        <ellipse cx="17.5" cy="15.5" rx="6" ry="3.6" fill="#ffffff" opacity="0.28" transform="rotate(-24 17.5 15.5)" />
        <g className="eddy-orb-eyes" fill="#f4fbf2">
          <circle cx="18.5" cy="23" r="2.4" />
          <circle cx="29.5" cy="23" r="2.4" />
        </g>
        <path d="M19 29.5 Q24 33.5 29 29.5" fill="none" stroke="#f4fbf2" strokeWidth="2.2" strokeLinecap="round" />
        <g className="eddy-orb-orbit">
          <circle cx="24" cy="24" r="21.5" fill="none" stroke="currentColor" strokeWidth="1.1" strokeDasharray="2 5" opacity="0.55" />
          <circle cx="45.5" cy="24" r="2.6" fill="#e9c46a" stroke="#173d28" strokeWidth="0.8" />
        </g>
      </svg>
    </span>
  );
}
