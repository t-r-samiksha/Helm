/**
 * Retry for transient provider errors: rate limits (429) and overload/5xx
 * from Groq, Gemini or Enkrypt. Daily-quota exhaustion is not retried, since
 * it won't recover in seconds.
 */

const DEFAULT_DELAYS_MS = [5_000, 15_000, 30_000];

function statusOf(err: unknown): number | undefined {
  const e = err as { statusCode?: number; status?: number; lastError?: unknown } | undefined;
  if (!e) return undefined;
  if (typeof e.statusCode === "number") return e.statusCode;
  if (typeof e.status === "number") return e.status;
  // AI SDK wraps its own exhausted retries in a RetryError with lastError.
  if (e.lastError) return statusOf(e.lastError);
  return undefined;
}

export function isTransientError(err: unknown): boolean {
  const msg = String((err as { message?: string })?.message ?? "");
  const isDailyQuota =
    /free_tier|PerDay|RESOURCE_EXHAUSTED|tokens per day|requests per day|\(TPD\)|\(RPD\)/i.test(msg);
  if (isDailyQuota) return false;
  const status = statusOf(err);
  if (status === 429 || (status !== undefined && status >= 500)) return true;
  // Network-level failures (no HTTP status at all) are transient too:
  // undici's "fetch failed" with ECONNRESET / timeouts underneath.
  return /\b(429|500|502|503|504)\b|rate limit|high demand|overloaded|try again|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|UND_ERR/i.test(
    msg
  );
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: { label?: string; delaysMs?: number[] } = {}
): Promise<T> {
  const delays = opts.delaysMs ?? DEFAULT_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransientError(err) || attempt >= delays.length) throw err;
      console.warn(
        `[retry] ${opts.label ?? "call"} failed (attempt ${attempt + 1}), retrying in ${delays[attempt]}ms:`,
        String((err as Error)?.message ?? err).slice(0, 200)
      );
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
  }
}
