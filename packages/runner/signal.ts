/** Native subscription signals, independent of execution configuration and tool schemas. */
import { isProxy } from "node:util/types";
import { error } from "./errors.ts";

const abortedGetter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;
export function captureSignal(value: unknown, phase: string): AbortSignal {
  try { if (!value || typeof value !== "object" || isProxy(value)) throw new Error(); Reflect.apply(abortedGetter, value, []); return value as AbortSignal; }
  catch { throw error("INVALID_ARGUMENT", phase); }
}
export function isAborted(signal: AbortSignal): boolean { return Reflect.apply(abortedGetter, signal, []); }
export function listenAbort(signal: AbortSignal, callback: () => void): () => void {
  const listener = () => { if (isAborted(signal)) callback(); };
  Reflect.apply(EventTarget.prototype.addEventListener, signal, ["abort", listener]);
  if (isAborted(signal)) callback();
  return () => { Reflect.apply(EventTarget.prototype.removeEventListener, signal, ["abort", listener]); };
}
