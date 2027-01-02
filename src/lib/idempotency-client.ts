/**
 * Stable Idempotency-Key per logical operation (red-team Stage C).
 *
 * A key is minted for one logical operation (identified by a
 * caller-supplied signature of its cost-relevant fields) and reused
 * for every retry of that same operation while its outcome is
 * unknown: double-clicks, and retries after a lost response (fetch
 * threw, so the server may have charged and delivered). Once any
 * HTTP response is received the outcome is known — delivered,
 * refused, refunded or charge-stands — so the key is retired and
 * the next user-initiated attempt is a new logical operation with a
 * fresh key. A different signature is always a new operation.
 *
 * Signatures are hashed (FNV-1a) so large bodies (photo base64,
 * document markdown) are never retained in memory; a hash collision
 * can only cause a server-side payload-conflict 409, never a
 * double charge, and that response retires the key.
 */
export function operationSignature(parts: unknown): string {
  const text = typeof parts === "string" ? parts : JSON.stringify(parts);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

export class LogicalOperationKeys {
  private pending = new Map<string, string>();
  private readonly mint: () => string;

  constructor(mint: () => string = () => crypto.randomUUID()) {
    this.mint = mint;
  }

  /** Key for this operation: reused while its outcome is unknown. */
  keyFor(signature: string): string {
    let key = this.pending.get(signature);
    if (!key) {
      key = this.mint();
      this.pending.set(signature, key);
      // Bound retained unknown-outcome keys (batch queues).
      while (this.pending.size > 64) {
        const oldest = this.pending.keys().next().value;
        if (oldest === undefined) break;
        this.pending.delete(oldest);
      }
    }
    return key;
  }

  /**
   * Call as soon as fetch resolves, whatever the status: the
   * outcome is known, so a later attempt must mint a fresh key.
   * Do NOT call when fetch throws (lost response) — the retry must
   * reuse the key so the server can refuse the duplicate.
   */
  responseReceived(signature: string): void {
    this.pending.delete(signature);
  }
}
