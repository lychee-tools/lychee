import { fail } from "./errors.js";

export interface Deadline {
  readonly signal: AbortSignal;
  check(): void;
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
    stop() { clearTimeout(timer); },
  };
}
