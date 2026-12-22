/** Internal retry policy for Gmail REST reads. */
import type { Deadline } from "./deadline.js";
import { fail } from "./errors.js";

export const maxTransientRetries = 2;
const maxBackoffMs = 5_000;
const maxForbiddenBytes = 8 * 1024;
const limitReasons = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);
const transientStatuses = new Set([429, 500, 502, 503, 504]);
// HTTP-date can arrive in IMF-fixdate or either obsolete HTTP date format.
const httpDate = /^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4})$/;

function retryAfterMs(value: string | null): number {
  if (value === null) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  if (!httpDate.test(value)) return 0;
  // The asctime form omits the timezone but HTTP dates are always UTC.
  const date = Date.parse(value.endsWith(" GMT") ? value : `${value} GMT`);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function isRateLimit(response: Response, check: () => void): Promise<boolean> {
  if (!response.body) return false;
  const reader = response.body.getReader(), bytes = new Uint8Array(maxForbiddenBytes);
  let length = 0, complete = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      check();
      if (chunk.done) { complete = true; break; }
      if (chunk.value.byteLength > bytes.length - length) return false;
      bytes.set(chunk.value, length);
      length += chunk.value.byteLength;
    }
    try {
      const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
      const errors = object(object(data)?.error)?.errors;
      return Array.isArray(errors) && errors.some((row: unknown) => {
        const reason = object(row)?.reason;
        return typeof reason === "string" && limitReasons.has(reason);
      });
    } catch { return false; }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** A number (including zero) marks a transient response; no upstream diagnostic leaves this boundary. */
export async function retryHint(response: Response, gmailGet: boolean, check: () => void): Promise<number | undefined> {
  if (gmailGet && response.status === 403) {
    if (!await isRateLimit(response, check)) return undefined;
  } else {
    // Don't let discarding an unread error body delay failure or retry.
    void response.body?.cancel().catch(() => {});
    if (!gmailGet || !transientStatuses.has(response.status)) return undefined;
  }
  return retryAfterMs(response.headers.get("retry-after"));
}

/** One cumulative backoff allowance per logical read, shared across any pages and detail GETs. */
export function createRetryBudget() {
  let remainingMs = maxBackoffMs;
  return async (retryIndex: number, minimumMs: number, deadline?: Deadline): Promise<void> => {
    deadline?.check();
    const delay = Math.max(minimumMs, Math.round(1_000 * 2 ** retryIndex * (1 + Math.random() / 4)));
    if (delay > remainingMs || (deadline && delay >= deadline.remainingMs())) fail("READ_FAILED");
    remainingMs -= delay;
    const signal = deadline?.signal;
    await new Promise<void>(resolve => {
      function finish() {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        resolve();
      }
      const timer = setTimeout(finish, delay);
      signal?.addEventListener("abort", finish, { once: true });
    });
    deadline?.check();
  };
}

export type RetryBudget = ReturnType<typeof createRetryBudget>;
