/**
 * Aggregate resource budget for one document extraction (Stage 6).
 *
 * Stage 3 bounded how many extractions run at once; this bounds what
 * ONE extraction may consume across every part/stream/slide/sheet it
 * touches: actual inflated bytes (verified against the zip directory,
 * never the declared sizes alone), XML nodes, extracted text and wall
 * time. Checks are cooperative — between parts, streams, slides, rows
 * and token batches. Since red-team Stage B extraction runs in a
 * killable worker thread with a hard heap cap and timeout (see
 * parser-isolation-server); this budget is the inner, cooperative
 * bound and every single inflate is additionally capped by
 * maxOutputLength so no one call can allocate past the budget.
 * Limits are sized for Render free tier (~512 MiB, gate allows 2
 * concurrent workers): 48 MiB inflated / 8M text chars / 600k XML
 * nodes per document keeps two workers plus the main process
 * inside the instance.
 *
 * A refusal is honest and pre-charge: callers surface userMessage and
 * charge nothing (document-markdown is free; generation refuses
 * before consuming credits).
 */
export class DocumentBudgetError extends Error {
  readonly userMessage: string;
  readonly code = "document_budget_exceeded";
  constructor(userMessage: string) {
    super(userMessage);
    this.userMessage = userMessage;
  }
}

export type ExtractionBudgetLimits = {
  /** Wall-clock budget for the whole extraction. */
  maxMs: number;
  /** Aggregate ACTUAL inflated bytes across all parts/streams read. */
  maxInflatedBytes: number;
  /** Aggregate XML element nodes across all parts parsed. */
  maxXmlNodes: number;
  /** Aggregate extracted text characters retained. */
  maxTextChars: number;
};

export const EXTRACTION_BUDGET_LIMITS: ExtractionBudgetLimits = {
  maxMs: 15_000,
  maxInflatedBytes: 48 * 1024 * 1024,
  maxXmlNodes: 600_000,
  maxTextChars: 8 * 1024 * 1024,
};

const TOO_BIG =
  "That document is too large or complex for Colosseum to convert safely. Split it into smaller files and try again — no credits were charged.";

export class ExtractionBudget {
  readonly limits: ExtractionBudgetLimits;
  private readonly startedAt: number;
  private readonly now: () => number;
  inflatedBytes = 0;
  xmlNodes = 0;
  textChars = 0;

  constructor(limits: Partial<ExtractionBudgetLimits> = {}, now: () => number = Date.now) {
    this.limits = { ...EXTRACTION_BUDGET_LIMITS, ...limits };
    this.now = now;
    this.startedAt = now();
  }

  /** Remaining inflated-byte allowance (for maxOutputLength caps). */
  inflatedRemaining(): number {
    return Math.max(0, this.limits.maxInflatedBytes - this.inflatedBytes);
  }

  checkTime(): void {
    if (this.now() - this.startedAt > this.limits.maxMs) {
      throw new DocumentBudgetError(
        "Converting that document took too long, so Colosseum stopped safely. Split it into smaller files and try again — no credits were charged.",
      );
    }
  }

  /** Charge ACTUAL inflated bytes; refuses past the aggregate cap. */
  consumeInflated(bytes: number): void {
    this.inflatedBytes += bytes;
    if (this.inflatedBytes > this.limits.maxInflatedBytes) throw new DocumentBudgetError(TOO_BIG);
    this.checkTime();
  }

  consumeXmlNodes(count: number): void {
    this.xmlNodes += count;
    if (this.xmlNodes > this.limits.maxXmlNodes) throw new DocumentBudgetError(TOO_BIG);
  }

  consumeText(chars: number): void {
    this.textChars += chars;
    if (this.textChars > this.limits.maxTextChars) throw new DocumentBudgetError(TOO_BIG);
  }
}
