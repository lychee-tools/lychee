/** Bounded, descriptor-safe JSON snapshots for structured calls and Chat. */
import { Buffer } from "node:buffer";
import { isProxy } from "node:util/types";
import type { JsonValue } from "@lychee-tools/contract";
import type { LlmErrorCode } from "./types.ts";
import { LlmCallError } from "./errors.ts";
import { stringifyChatJson } from "./chat/json.ts";

const fail = (code: LlmErrorCode): never => { throw new LlmCallError(code, "Invalid Responses JSON."); };

export type JsonLimits = { bytes: number; depth: number; nodes: number };
type CaptureOptions = { plainObjects?: boolean };

const needsEscape = /["\\\x00-\x1f]/; // eslint-disable-line no-control-regex -- JSON escapes ASCII controls.

/** Charge compact UTF-8 JSON (including signed zero) without allocating a serialized copy. */
export function boundedJsonCapture(code: LlmErrorCode, limits: JsonLimits, { plainObjects = false }: CaptureOptions = {}) {
  const active = new Set<object>();
  let nodes = 0, bytes = 0;
  function charge(count: number) {
    bytes += count;
    if (bytes > limits.bytes) fail(code);
  }
  function chargeString(value: string) {
    if (value.length + 2 > limits.bytes - bytes || !value.isWellFormed()) fail(code);
    charge(2 + Buffer.byteLength(value));
    if (needsEscape.test(value)) {
      for (let i = 0; i < value.length; i++) {
        const unit = value.charCodeAt(i);
        if (unit === 34 || unit === 92 || unit === 8 || unit === 9 || unit === 10 || unit === 12 || unit === 13) charge(1);
        else if (unit < 32) charge(5);
      }
    }
  }
  function copy(value: unknown, depth: number): JsonValue {
    if (++nodes > limits.nodes || depth > limits.depth) return fail(code);
    if (value === null || typeof value === "boolean") {
      charge(value === false ? 5 : 4);
      return value;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return fail(code);
      charge(Object.is(value, -0) ? 2 : String(value).length);
      return value;
    }
    if (typeof value === "string") {
      chargeString(value);
      return value;
    }
    if (!value || typeof value !== "object" || isProxy(value) || active.has(value)) return fail(code);
    const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return fail(code);
    if (array && value.length > limits.nodes - nodes) return fail(code);
    charge(2);
    active.add(value);
    try {
      const result: JsonValue[] | Record<string, JsonValue> = array ? [] : plainObjects ? {} : Object.create(null);
      let count = 0;
      for (const key of Reflect.ownKeys(value)) {
        const field = Object.getOwnPropertyDescriptor(value, key)!;
        if (!field.enumerable) continue;
        if (typeof key !== "string" || !Object.hasOwn(field, "value")) return fail(code);
        if (count > 0) charge(1);
        if (Array.isArray(result)) {
          if (key !== String(count)) return fail(code);
          result.push(copy(field.value, depth + 1));
        } else {
          chargeString(key);
          charge(1);
          const item = copy(field.value, depth + 1);
          if (plainObjects) Object.defineProperty(result, key, { value: item, enumerable: true, writable: true, configurable: true });
          else result[key] = item;
        }
        count++;
      }
      if (array && count !== value.length) return fail(code);
      return result;
    } finally { active.delete(value); }
  }
  // An assembled wire document can add punctuation beyond the sum charged by copy().
  function finish<T extends JsonValue>(result: T): T {
    if (Buffer.byteLength(stringifyChatJson(result)) > limits.bytes) fail(code);
    return result;
  }
  return { copy, finish };
}

export function captureBoundedJson(input: unknown, code: LlmErrorCode, limits: JsonLimits, options?: CaptureOptions): JsonValue {
  return boundedJsonCapture(code, limits, options).copy(input, 0);
}
