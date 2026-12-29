import { fail } from "./errors.js";

export interface ReadWindow {
  readonly signal?: AbortSignal;
  check(): void;
  remainingMs(): number;
}

export interface Deadline extends ReadWindow {
  readonly signal: AbortSignal;
  stop(): void;
}

/** An audit fault can stop this read, including reads without an overall deadline. */
export function readWindow(signal?: AbortSignal): ReadWindow {
  return {
    signal,
    check() { if (signal?.aborted) fail("READ_FAILED"); },
    remainingMs() { return Infinity; },
  };
}

/** Bounds asynchronous work and detects expiry even before Node can run the timer callback. */
export function startDeadline(milliseconds: number, parent?: ReadWindow): Deadline {
  const expiresAt = performance.now() + milliseconds;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), milliseconds).unref();
  return {
    signal: parent?.signal ? AbortSignal.any([controller.signal, parent.signal]) : controller.signal,
    check() {
      parent?.check();
      if (performance.now() >= expiresAt) controller.abort();
      if (controller.signal.aborted) fail("READ_FAILED");
    },
    remainingMs() { return Math.min(parent?.remainingMs() ?? Infinity, Math.max(0, expiresAt - performance.now())); },
    stop() { clearTimeout(timer); },
  };
}
