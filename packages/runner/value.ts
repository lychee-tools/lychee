import { isAbsolute } from "node:path";
import { types } from "node:util";
import { error } from "./errors.ts";
import { captureJson } from "./json-capture.ts";
import type { RunnerErrorCode } from "./types.ts";
import type { JsonValue } from "@lychee-tools/contract";

export const jobPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?![\s\S])/;
export const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}(?![\s\S])/;
function text(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed();
}
export function nonempty(value: unknown): value is string {
  return text(value) && !!value.trim();
}
export function argument(ok: unknown): asserts ok {
  if (!ok) throw error("INVALID_ARGUMENT", "arguments");
}
export function directoryArgument(value: unknown): asserts value is string {
  argument(nonempty(value) && isAbsolute(value) && !value.includes("\0"));
}
export function assertJobId(value: unknown): asserts value is string {
  argument(text(value) && value.length <= 128 && jobPattern.test(value));
}
export function assertRunId(value: unknown): asserts value is string {
  argument(text(value) && idPattern.test(value));
}
export function natural(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
/** Read data properties only. No getters, proxies, toJSON, or caller-owned references survive capture. */
export function copyJson(value: unknown, code: RunnerErrorCode = "INVALID_ARGUMENT", phase = "capture",
  limits: { depth: number; nodes: number; bytes?: number } = { depth: 256, nodes: 1_000_000 }): JsonValue {
  return captureJson(value, { hidden: "reject", limits, byteMode: "incremental", maxBytes: limits.bytes,
    invalid: () => { throw error(code, phase); } });
}
/** Check an unknown record after descriptor-safe capture. The check never sees caller-owned data. */
export function checkCaptured<T>(input: unknown, check: (value: unknown) => value is T): input is T {
  let value;
  try { value = copyJson(input, "INVALID_DATA", "records"); }
  catch { return false; }
  return check(value);
}
/** One capture boundary for audit and log object payloads; roots must be JSON objects. */
export function captureJsonObjectPayload(value: unknown, code: RunnerErrorCode = "INVALID_ARGUMENT", phase = "capture"):
  Record<string, JsonValue> {
  const captured = copyJson(value, code, phase, { depth: 256, nodes: 1_000_000, bytes: 100_000_000 });
  if (!object(captured)) throw error(code, phase);
  return captured;
}
export function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && !types.isProxy(value);
}
/** SDK option bags may contain functions; their properties still must be plain data. */
export function properties(value: unknown, allowed: string[]): Record<string, unknown> {
  argument(object(value));
  argument([Object.prototype, null].includes(Object.getPrototypeOf(value)));
  const output: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    argument(typeof key === "string" && allowed.includes(key));
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    argument("value" in descriptor && descriptor.enumerable);
    output[key] = descriptor.value;
  }
  return output;
}
export function timestamp(value: unknown): value is string {
  if (!text(value) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return false;
  const normalized = value.includes(".") ? value : value.replace("Z", ".000Z");
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === normalized;
}
