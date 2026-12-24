export type BatchOutput = "textbook" | "study-set" | "library";
export type BatchStatus = "waiting" | "uploading" | "generating" | "done" | "failed" | "cancelled" | "library-only";

export const MAX_PDF_BYTES = 50 * 1024 * 1024;
import { PDF_CREDITS_PER_HOUR } from "./ai-credits";

export { PDF_CREDITS_PER_HOUR };
export const BATCH_CREDIT_COST: Record<BatchOutput, number> = {
  textbook: 2,
  "study-set": 1,
  library: 0,
};

export type BatchCandidate = { name: string; size: number; type?: string };

export function validateBatchFiles<T extends BatchCandidate>(
  incoming: T[],
  existingNames: string[] = [],
): { accepted: T[]; rejected: { file: T; reason: string }[] } {
  const seen = new Set(existingNames.map((name) => name.trim().toLowerCase()));
  const accepted: T[] = [];
  const rejected: { file: T; reason: string }[] = [];
  for (const file of incoming) {
    const key = file.name.trim().toLowerCase();
    if (!file.name.toLowerCase().endsWith(".pdf") || (file.type && file.type !== "application/pdf")) {
      rejected.push({ file, reason: "Not a PDF file." });
    } else if (file.size <= 0) {
      rejected.push({ file, reason: "That file is empty." });
    } else if (file.size > MAX_PDF_BYTES) {
      rejected.push({ file, reason: "Larger than 50 MB." });
    } else if (seen.has(key)) {
      rejected.push({ file, reason: "Already in the queue (same file name)." });
    } else {
      seen.add(key);
      accepted.push(file);
    }
  }
  return { accepted, rejected };
}

export function batchCreditTotal(count: number, output: BatchOutput): number {
  return Math.max(0, count) * BATCH_CREDIT_COST[output];
}

/**
 * How many files can generate within the hourly PDF-credit allowance.
 * Remaining files can still be filed in the library for 0 credits.
 */
export function planBatchWithinQuota(
  count: number,
  output: BatchOutput,
  creditsAvailable = PDF_CREDITS_PER_HOUR,
): { generateCount: number; libraryOnlyCount: number; creditsNeeded: number; exceedsQuota: boolean } {
  const cost = BATCH_CREDIT_COST[output];
  const creditsNeeded = batchCreditTotal(count, output);
  if (cost === 0) return { generateCount: 0, libraryOnlyCount: count, creditsNeeded: 0, exceedsQuota: false };
  const generateCount = Math.min(count, Math.floor(Math.max(0, creditsAvailable) / cost));
  return {
    generateCount,
    libraryOnlyCount: count - generateCount,
    creditsNeeded,
    exceedsQuota: creditsNeeded > creditsAvailable,
  };
}

export type BatchItemResult<R> =
  | { status: "done"; value: R }
  | { status: "failed"; error: string }
  | { status: "cancelled" };

/**
 * Runs items one at a time. One failure never stops the batch, and
 * cancellation only stops items that have not started yet.
 */
export async function runBatchSequentially<T, R>(
  items: T[],
  worker: (item: T, index: number) => Promise<R>,
  options: {
    isCancelled?: () => boolean;
    onStart?: (index: number) => void;
    onSettled?: (index: number, result: BatchItemResult<R>) => void;
  } = {},
): Promise<BatchItemResult<R>[]> {
  const results: BatchItemResult<R>[] = [];
  for (let index = 0; index < items.length; index += 1) {
    if (options.isCancelled?.()) {
      const result: BatchItemResult<R> = { status: "cancelled" };
      results.push(result);
      options.onSettled?.(index, result);
      continue;
    }
    options.onStart?.(index);
    try {
      const value = await worker(items[index], index);
      const result: BatchItemResult<R> = { status: "done", value };
      results.push(result);
      options.onSettled?.(index, result);
    } catch (cause) {
      const result: BatchItemResult<R> = {
        status: "failed",
        error: cause instanceof Error ? cause.message : "That file could not be processed.",
      };
      results.push(result);
      options.onSettled?.(index, result);
    }
  }
  return results;
}

export function estimatePdfPages(sizeBytes: number): number {
  // Rough planning estimate only (~120 KB/page); the server counts real pages.
  return Math.max(1, Math.round(sizeBytes / (120 * 1024)));
}
