/** Read native AbortSignal state without calling caller-owned getters or exposing abort reasons. */
import { isProxy } from "node:util/types";

const getAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;
const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
export function captureAbortSignal(value: unknown): AbortSignal | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || isProxy(value)) throw new TypeError("Expected AbortSignal.");
  Reflect.apply(getAborted, value, []); // Native brand check; arbitrary signal-shaped objects are rejected.
  return value as AbortSignal;
}
export function isAborted(signal?: AbortSignal): boolean { return signal !== undefined && Reflect.apply(getAborted, signal, []); }
export function onAbort(signal: AbortSignal | undefined, callback: () => void): () => void {
  if (!signal) return () => {};
  const listener = () => { if (isAborted(signal)) callback(); };
  Reflect.apply(add, signal, ["abort", listener]);
  if (isAborted(signal)) callback();
  return () => { Reflect.apply(remove, signal, ["abort", listener]); };
}
