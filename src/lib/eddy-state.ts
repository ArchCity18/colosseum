/**
 * Eddy's one honest state (UI Stage 4, brief section 7).
 *
 * A single derived state drives the orb, the top-bar Ask Eddy
 * button, the panel/drawer header and the aria-live status, so the
 * four can never disagree. The rules that matter:
 *  - thinking/working only while a run / approved action is
 *    actually in flight — never animated as running otherwise;
 *  - completed only when a run or an approved action really
 *    returned success — a failed, declined, expired or revoked
 *    proposal never reads as done;
 *  - awaiting-approval while a live card waits on the student;
 *  - needs-intervention when only the student can unblock Eddy
 *    (escalation, budget refusal, expired/revoked/blocked card).
 * Pure and dependency-free so the mapping is unit-tested directly.
 */

export type EddyState =
  | "idle"
  | "thinking"
  | "working"
  | "awaiting-approval"
  | "completed"
  | "failed"
  | "needs-intervention";

/** How a proposal card settled, for state derivation and card copy. */
export type ProposalOutcome = "done" | "declined" | "blocked";

export const EDDY_STATES: readonly EddyState[] = [
  "idle", "thinking", "working", "awaiting-approval",
  "completed", "failed", "needs-intervention",
];

/** Short label (state pill) + header line, per state. */
export const EDDY_STATE_COPY: Record<EddyState, { label: string; header: string }> = {
  idle: { label: "Ready", header: "Your study agent — ready when you are" },
  thinking: { label: "Thinking", header: "Thinking through your materials…" },
  working: { label: "Working", header: "Working on the action you approved…" },
  "awaiting-approval": {
    label: "Awaiting approval",
    header: "Waiting for your approval — nothing has run yet",
  },
  completed: { label: "Completed", header: "Completed — over to you" },
  failed: {
    label: "Didn't complete",
    header: "That didn't complete — nothing was marked done",
  },
  "needs-intervention": {
    label: "Needs your call",
    header: "Needs your call before going further",
  },
};

export type EddyStateInput = {
  /** A model/deterministic run is in flight. */
  running: boolean;
  /** An approved proposal is executing right now. */
  working: boolean;
  /** The last run or approved action failed (not a form hint). */
  failed: boolean;
  /** Result status, when a result is on screen. */
  resultStatus?:
    | "completed" | "needs-approval" | "refused-budget" | "step-cap"
    | "failed" | "escalated" | "settings" | null;
  /** The result carries an escalation question for the student. */
  escalation?: boolean;
  /** Proposals on screen, with expiry for liveness. */
  proposals?: readonly { id: string; expiresAt: string }[];
  /** Settled outcomes by proposal id. */
  outcomes?: Readonly<Record<string, ProposalOutcome>>;
  /** Eddy was turned off after issue: proposals are revoked. */
  revoked?: boolean;
  nowMs: number;
};

export function deriveEddyState(input: EddyStateInput): EddyState {
  // In-flight truth first: these are the only animated-as-running
  // states, and each exists only while its work really runs.
  if (input.working) return "working";
  if (input.running) return "thinking";
  // A failure outranks a still-live card: the student must see
  // "didn't complete" before deciding whether to retry or decline.
  if (input.failed) return "failed";
  if (input.escalation || input.resultStatus === "escalated") {
    return "needs-intervention";
  }
  const proposals = input.proposals ?? [];
  const outcomes = input.outcomes ?? {};
  const live = proposals.filter(
    (p) => !outcomes[p.id] && !input.revoked &&
      Date.parse(p.expiresAt) > input.nowMs);
  if (live.length > 0) return "awaiting-approval";
  if (input.resultStatus === "failed" || input.resultStatus === "step-cap") {
    return "failed";
  }
  if (input.resultStatus === "refused-budget") return "needs-intervention";
  if (proposals.length > 0) {
    const settled = proposals.map((p) => outcomes[p.id]);
    if (settled.includes("done")) return "completed";
    if (settled.includes("blocked")) return "needs-intervention";
    // Every card declined: Eddy is simply ready again — the run
    // finished, but nothing the student declined reads as done.
    if (settled.every((o) => o === "declined")) return "idle";
    // Undecided but no longer live: expired or revoked. Only the
    // student can restart it, so it needs their call.
    return "needs-intervention";
  }
  if (input.resultStatus) return "completed";
  return "idle";
}
