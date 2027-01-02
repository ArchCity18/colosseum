import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Server-issued Eddy approvals (red-team Stage E).
 *
 * The approval hash (agent-approval.ts) is unkeyed: it binds the
 * card to the execution, but anyone holding a session could mint a
 * 64-hex hash and claim/burn it, and spend routes accepted any
 * header value. Now the agent route — the only place proposals are
 * issued — HMAC-signs hash+kind+owner+expiry with
 * EDDY_APPROVAL_SECRET (server-only, >= 32 chars). The claim route
 * and the spend routes verify the signature before anything runs.
 *
 * Fail closed: with no/short secret, signing returns null and
 * verification always fails, so Eddy proposals cannot execute
 * until the operator sets the secret. Direct (non-Eddy) use of the
 * study routes is unaffected. Set the secret on Render BEFORE
 * merging/deploying this change (see docs/redteam-stage-e).
 *
 * Residual, honest: the signature proves the server issued this
 * hash for this kind/owner/expiry. It does not re-bind spend-route
 * body parameters (document path / council topic) server-side; the
 * card-bound hash is verified in the browser, and the account
 * owner can spend their own credits on their own documents
 * directly anyway. Approvals gate Eddy proposals, not the owner.
 */

export type ApprovalSignatureFields = {
  approvalHash: string;
  kind: string;
  ownerId: string;
  expiresAt: string;
};

const MIN_SECRET_LENGTH = 32;

function secretFrom(env: Record<string, string | undefined>): string | null {
  const secret = env.EDDY_APPROVAL_SECRET?.trim();
  return secret && secret.length >= MIN_SECRET_LENGTH ? secret : null;
}

function signedPayload(fields: ApprovalSignatureFields): string {
  return [
    "eddy-approval-v1",
    fields.kind,
    fields.ownerId,
    fields.expiresAt,
    fields.approvalHash,
  ].join("\n");
}

/** HMAC signature for an issued proposal, or null if unconfigured. */
export function signApproval(
  fields: ApprovalSignatureFields,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const secret = secretFrom(env);
  if (!secret) return null;
  return createHmac("sha256", secret).update(signedPayload(fields)).digest("hex");
}

/** Constant-time verification; false when unconfigured/malformed. */
export function verifyApprovalSignature(
  fields: ApprovalSignatureFields,
  signature: unknown,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (typeof signature !== "string" || !/^[0-9a-f]{64}$/.test(signature)) {
    return false;
  }
  const expected = signApproval(fields, env);
  if (!expected) return false;
  return timingSafeEqual(
    Buffer.from(expected, "hex"),
    Buffer.from(signature, "hex"),
  );
}

export type ParsedApprovalHeader = ApprovalSignatureFields & {
  signature: string;
};

export function parseApprovalHeader(
  headerValue: string | null | undefined,
): ParsedApprovalHeader | null {
  if (!headerValue) return null;
  const parts = headerValue.split(".");
  if (parts.length !== 5 || parts[0] !== "v1") return null;
  const [, kind, expiresMs, approvalHash, signature] = parts;
  if (!kind || !/^[0-9a-f]{64}$/.test(approvalHash)) return null;
  if (!/^[0-9]{1,15}$/.test(expiresMs)) return null;
  const expiresAt = new Date(Number(expiresMs)).toISOString();
  return { kind, expiresAt, approvalHash, signature, ownerId: "" };
}

/**
 * Full spend-route check: header present => it must be a valid,
 * unexpired, server-issued approval for this route's kind and the
 * session owner. Header absent => direct use, allowed (kill-switch
 * handling stays with eddyApprovalRevoked).
 */
export function spendApprovalCheck(
  headerValue: string | null | undefined,
  expectedKind: string,
  ownerId: string,
  env: Record<string, string | undefined> = process.env,
  nowMs: number = Date.now(),
): { ok: true; eddy: boolean } | { ok: false; message: string } {
  if (!headerValue) return { ok: true, eddy: false };
  const parsed = parseApprovalHeader(headerValue);
  if (!parsed || parsed.kind !== expectedKind) {
    return { ok: false, message: "This Eddy approval could not be verified, so nothing ran and nothing was charged. Ask Eddy again for a fresh proposal." };
  }
  if (Date.parse(parsed.expiresAt) <= nowMs) {
    return { ok: false, message: "This Eddy approval has expired, so nothing ran and nothing was charged. Ask Eddy again for a fresh proposal." };
  }
  if (!verifyApprovalSignature({ ...parsed, ownerId }, parsed.signature, env)) {
    return { ok: false, message: "This Eddy approval could not be verified, so nothing ran and nothing was charged. Ask Eddy again for a fresh proposal." };
  }
  return { ok: true, eddy: true };
}
