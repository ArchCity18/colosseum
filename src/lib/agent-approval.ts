/**
 * Exact, bound, single-use approvals for Eddy proposals (Stage 5;
 * Eddy audit fix Stage 3).
 *
 * A proposal is bound at creation by a SHA-256 hash (v2) over its
 * canonical parameters + costs + owner + expiry + unique id +
 * provenance. Provenance is inside the hash, so stripping the
 * "proposed after reading your materials" warning after issue
 * invalidates the approval instead of quietly removing the warning.
 * The approval card shows those exact parameters; execution
 * re-computes the hash and refuses on any mismatch, on expiry, or
 * on owner mismatch. Swapping a task, document path, council topic,
 * memory text, cost, or provenance after approval therefore cannot
 * execute — the hash will not match. Proposals issued before v2
 * (15-minute TTL) simply fail verification after deploy and the
 * student asks Eddy again; there is no v1 acceptance path.
 *
 * The hash itself is UNKEYED (it binds what executes to what the
 * card showed; the browser verifies it locally). Server issuance
 * is proven separately (Stage E): the agent route HMAC-signs
 * hash+kind+owner+expiry with EDDY_APPROVAL_SECRET, and the claim
 * and spend routes verify that signature before anything runs, so
 * a forged 64-hex hash can no longer be claimed or burned. The
 * account owner can still spend their own credits directly --
 * approvals gate Eddy proposals, not the owner's own actions.
 * Single-use is enforced server-side, where a secret is not needed:
 * spend proposals carry a deterministic approval-derived
 * idempotency key into the downstream route's durable claim
 * (migration 0029), and local write proposals (create-tasks,
 * memory) must win a server consumption claim in scope
 * 'eddy-approval' (migration 0030, POST /api/agent/approval)
 * before they execute, then settle it completed/failed. The
 * client audit log is only a fast-path record now — its 200-entry
 * cap, another tab, or another device can no longer make a
 * proposal replayable, because the claim row lives in Postgres
 * (15-minute lease, 24-hour completed retention, both covering
 * the proposal's 15-minute TTL).
 *
 * SHA-256 is implemented here in pure TypeScript so the identical code
 * runs on the server (binding at proposal time) and in the browser
 * (verification at execution time) with no new dependency. Test
 * vectors pin it against the standard.
 */

/** Canonical JSON: object keys sorted recursively, arrays in order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLength = bytes.length * 8;
  const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 4, bitLength >>> 0);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 2 ** 32));
  let h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let block = 0; block < padded.length; block += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + s1 + ch + K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h = h.map((value, i) => (value + [a, b, c, d, e, f, g, hh][i]) >>> 0);
  }
  return h.map((value) => value.toString(16).padStart(8, "0")).join("");
}

/** Structural shape of a bound proposal (see AgentProposal in agent.ts). */
export type BoundProposal = {
  id: string;
  kind: string;
  label: string;
  costAssistant: number;
  costDocument: number;
  ownerId: string;
  issuedAt: string;
  expiresAt: string;
  approvalHash: string;
  /** Deterministic harness classification, bound into the v2 hash. */
  provenance: "goal" | "after-materials" | "after-memory";
  tasks?: { title: string; course: string; dueAt: string }[];
  documentPath?: string;
  course?: string;
  topic?: string;
  proposal?: unknown;
};

/** The exact parameters the approval binds, per proposal kind. */
export function proposalParams(proposal: BoundProposal): Record<string, unknown> {
  switch (proposal.kind) {
    case "create-tasks":
      return { tasks: proposal.tasks ?? [] };
    case "generate-study-set":
    case "generate-textbook":
      return { documentPath: proposal.documentPath ?? "", course: proposal.course ?? "" };
    case "council-explain":
      return { topic: proposal.topic ?? "" };
    case "memory":
      return { memory: proposal.proposal ?? null };
    default:
      return {};
  }
}

export function computeApprovalHash(proposal: Omit<BoundProposal, "approvalHash">): string {
  return sha256Hex(canonicalJson({
    v: 2,
    id: proposal.id,
    kind: proposal.kind,
    label: proposal.label,
    costAssistant: proposal.costAssistant,
    costDocument: proposal.costDocument,
    ownerId: proposal.ownerId,
    issuedAt: proposal.issuedAt,
    expiresAt: proposal.expiresAt,
    provenance: proposal.provenance,
    params: proposalParams(proposal as BoundProposal),
  }));
}

/** Short fingerprint shown on the card so the student can eyeball it. */
export function approvalFingerprint(hash: string): string {
  return hash.slice(0, 12);
}

export type ApprovalCheck =
  | { ok: true }
  | { ok: false; reason: "owner-mismatch" | "expired" | "hash-mismatch" | "replayed"; message: string };

/**
 * Gate every execution must pass locally. `consumedHashes` is the
 * fast-path record (approval hashes already approved-and-executed
 * in the workspace audit log); the authoritative single-use check
 * is the server consumption claim / downstream idempotency claim,
 * because this list is capped and per-device.
 */
export function verifyApproval(
  proposal: BoundProposal,
  ownerId: string,
  consumedHashes: Iterable<string>,
  now = new Date(),
): ApprovalCheck {
  if (proposal.ownerId !== ownerId) {
    return { ok: false, reason: "owner-mismatch", message: "This approval was issued for a different account, so nothing ran." };
  }
  if (!Number.isFinite(Date.parse(proposal.expiresAt)) || Date.parse(proposal.expiresAt) <= now.getTime()) {
    return { ok: false, reason: "expired", message: "This approval has expired, so nothing ran and nothing was charged for it. Ask Eddy again for a fresh proposal." };
  }
  if (computeApprovalHash(proposal) !== proposal.approvalHash) {
    return { ok: false, reason: "hash-mismatch", message: "This proposal no longer matches exactly what was approved, so nothing ran. Ask Eddy again and check the new card." };
  }
  for (const hash of consumedHashes) {
    if (hash === proposal.approvalHash) {
      return { ok: false, reason: "replayed", message: "This approval was already used, so it cannot run again. Ask Eddy again if you want it repeated." };
    }
  }
  return { ok: true };
}

/**
 * Deterministic idempotency key for the spend route behind an
 * approval: retrying the same approval (lost response, double tap)
 * reuses the key, so the route's duplicate guard refuses a second
 * charge instead of executing twice.
 */
export function approvalIdempotencyKey(hash: string): string {
  const hex = hash.padEnd(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Proposal kinds that execute locally and need a server claim. */
export const LOCAL_APPROVAL_KINDS = ["create-tasks", "memory"] as const;
export function isLocalApprovalKind(kind: string): boolean {
  return (LOCAL_APPROVAL_KINDS as readonly string[]).includes(kind);
}

/**
 * Deterministic consumption-claim key for a local approval. The
 * route derives it server-side from the approval hash; the raw key
 * is hashed again before it reaches Postgres (durable-idempotency).
 */
export function approvalClaimKey(hash: string): string {
  return `eddy-approval-v2-${hash}`;
}

/**
 * Audit-log detail for a proposal: kind, provenance and counts
 * only. Never the label, topic, correction text, course, document
 * name, or goal — the approval hash (stored beside the entry) is
 * the identifier, and the card the student approved held the text.
 */
export function proposalAuditDetail(proposal: BoundProposal): string {
  const base = `${proposal.kind} provenance=${proposal.provenance}`;
  if (proposal.kind === "create-tasks") {
    return `${base} tasks=${proposal.tasks?.length ?? 0}`;
  }
  if (proposal.kind === "memory") {
    const kind = (proposal.proposal as { kind?: unknown } | null)?.kind;
    const safe = kind === "style" || kind === "exam" || kind === "correction"
      ? kind : "unknown";
    return `${base} memory=${safe}`;
  }
  return base;
}

const PROPOSAL_DETAIL =
  /^(create-tasks|generate-study-set|generate-textbook|council-explain|memory) provenance=(goal|after-materials|after-memory)( tasks=\d+| memory=(style|exam|correction|unknown))?$/;
const KNOWN_TOOLS =
  /^(list_materials|search_documents|due_and_weak|propose_exam_plan|create_tasks|generate_study_set|generate_textbook|council_explain|propose_memory|start_review)$/;

/**
 * Minimise a stored audit detail on read (Eddy audit Stage 3).
 * Entries written before minimisation carried proposal labels
 * (topic/correction/course/document text); synced or tampered
 * entries could carry anything. Only allowlisted kind/count/enum
 * shapes survive — everything else is replaced, so old content
 * clears from display, storage and sync on the next write. New
 * audit actions must add their safe shape here or their detail
 * is minimised by default (fail-safe for privacy).
 */
export function minimiseAuditDetail(action: string, detail: string): string {
  const safe: Record<string, RegExp> = {
    proposed: PROPOSAL_DETAIL,
    approved: PROPOSAL_DETAIL,
    declined: PROPOSAL_DETAIL,
    "approval-claim-failed": PROPOSAL_DETAIL,
    classified: /^(exam-prep|generation|question|general|settings)\/(low|consequential)$/,
    tool: KNOWN_TOOLS,
    "tool-error": KNOWN_TOOLS,
    "proposal-invalid": KNOWN_TOOLS,
    completed: /^steps \d+$/,
    "empty-answer": /^steps \d+$/,
    "step-cap": /^max \d+ steps$/,
    "refused-budget": /^(budget \d+ < base \d+|proposed assistant \d+, document \d+)$/,
    "model-failed": /^step \d+ [a-z-]+( \d+)?$/,
    "degraded-fallback": /^(weakest|find-materials|exam-plan): [a-z-]+$/,
    "tool-calls-capped": /^\d+ calls requested, 4 allowed per step$/,
    escalated: /^exam course\/date ambiguous$/,
  };
  if (action === "tool-invalid") {
    return KNOWN_TOOLS.test(detail) ? detail : "unknown-tool";
  }
  if (
    action.startsWith("approval-") ||
    action === "proposed" || action === "approved" || action === "declined"
  ) {
    return PROPOSAL_DETAIL.test(detail) ? detail : "proposal detail minimised";
  }
  const pattern = safe[action];
  return pattern?.test(detail) ? detail : "detail minimised";
}

/**
 * Spend-route header form (Stage E): v1.<kind>.<expiresAt>.<hash>.
 * <signature>, where the signature is the server HMAC issued with
 * the proposal. Pure string building -- verification is server-only
 * (agent-approval-server.ts).
 */
export function approvalHeaderValue(proposal: {
  kind: string; expiresAt: string; approvalHash: string;
  approvalSignature?: string;
}): string {
  // Expiry as epoch ms: ISO text contains dots, the field separator.
  return ["v1", proposal.kind, String(Date.parse(proposal.expiresAt)),
    proposal.approvalHash, proposal.approvalSignature ?? ""].join(".");
}
