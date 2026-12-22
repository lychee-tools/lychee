import { fail } from "./errors.js";

export interface Deadline {
  readonly signal: AbortSignal;
  check(): void;
  remainingMs(): number;
  stop(): void;
}

/** Bounds asynchronous work and detects expiry even before Node can run the timer callback. */
export function startDeadline(milliseconds: number): Deadline {
  const expiresAt = performance.now() + milliseconds;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), milliseconds).unref();
  return {
    signal: controller.signal,
    check() {
      if (performance.now() >= expiresAt) controller.abort();
      if (controller.signal.aborted) fail("READ_FAILED");
    },
    remainingMs() { return Math.max(0, expiresAt - performance.now()); },
    stop() { clearTimeout(timer); },
  };
}
