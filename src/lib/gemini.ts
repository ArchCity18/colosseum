/**
 * Gemini model selection with a quota fallback.
 *
 * On the free tier, Flash-Lite models carry far more daily quota than
 * regular Flash models, and each model has its own quota bucket. So the
 * primary model is a Flash-Lite, and when it is rate-limited, busy, or
 * unavailable we retry once on a second Flash-Lite instead of failing
 * the student's request.
 */
export function geminiModelChain(env: Record<string, string | undefined> = process.env): string[] {
  const primary = env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";
  const fallback = env.GEMINI_FALLBACK_MODEL?.trim() || "gemini-3.1-flash-lite";
  return [...new Set([primary, fallback])];
}

export function geminiErrorStatus(error: unknown): number | null {
  return error && typeof error === "object" && "status" in error && typeof error.status === "number"
    ? error.status
    : null;
}

/** Errors where trying the next model in the chain can plausibly succeed. */
export function isModelFallbackError(error: unknown): boolean {
  const status = geminiErrorStatus(error);
  return status === 404 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

export async function withModelFallback<T>(
  run: (model: string) => Promise<T>,
  signal?: AbortSignal,
  chain?: string[],
): Promise<T> {
  const models = chain?.length ? [...new Set(chain)] : geminiModelChain();
  let lastError: unknown;
  for (const [index, model] of models.entries()) {
    try {
      return await run(model);
    } catch (error) {
      lastError = error;
      const hasNext = index < models.length - 1;
      // Never start a fallback attempt after the route deadline or a
      // client disconnect: that would spend provider quota on work
      // nobody will receive.
      if (!hasNext || signal?.aborted || !isModelFallbackError(error)) throw error;
      console.error("Gemini model failed; retrying with fallback model", {
        model,
        status: geminiErrorStatus(error),
      });
    }
  }
  throw lastError;
}
