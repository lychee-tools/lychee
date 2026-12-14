/** Shared descriptor-safe JSON traversal. Callers select the metadata, budget and error policies. */
import { isProxy } from "node:util/types";
import { stringifyJson } from "./json.ts";
import type { JsonValue } from "@lychee-tools/contract";

type CaptureOptions = {
  hidden: "reject" | "ignore";
  limits: { depth: number; nodes: number };
  invalid: () => never;
} & ({ byteMode: "incremental"; maxBytes?: number } | { byteMode: "serialized"; maxBytes: number });

export function captureJson(value: unknown, options: CaptureOptions): JsonValue {
  const { limits, invalid } = options;
  const ignoreHidden = options.hidden === "ignore";
  const incrementalBytes = options.byteMode === "incremental" ? options.maxBytes : undefined;
  const active = new Set<object>();
  let nodes = 0, bytes = 0, characters = 0;

  function account(size: number): void {
    if (incrementalBytes !== undefined && (bytes += size) > incrementalBytes) invalid();
  }

  function stringBytes(value: string): void {
    if (incrementalBytes === undefined) return;
    // Refuse an oversized primitive before creating its escaped JSON representation.
    if (Buffer.byteLength(value) > incrementalBytes - bytes) invalid();
    account(Buffer.byteLength(JSON.stringify(value)));
  }

  function copy(value: unknown, depth: number): JsonValue {
    if (++nodes > limits.nodes || depth > limits.depth) return invalid();
    if (value === null || typeof value === "boolean") {
      account(value === null || value === true ? 4 : 5);
      return value;
    }
    if (typeof value === "string") {
      if (options.byteMode === "serialized" && !((characters += value.length) <= options.maxBytes)) return invalid();
      if (!value.isWellFormed()) return invalid();
      stringBytes(value);
      return value;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return invalid();
      if (incrementalBytes !== undefined) account(Object.is(value, -0) ? 2 : JSON.stringify(value).length);
      return value;
    }
    if (typeof value !== "object" || isProxy(value) || active.has(value)) return invalid();
    const array = Array.isArray(value), proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype || value.length > limits.nodes - nodes : proto !== Object.prototype && proto !== null) return invalid();
    active.add(value);
    try {
      // Only strict capture can reject by raw key count: metadata does not consume the Conversation budget.
      const ownKeys = ignoreHidden ? undefined : Reflect.ownKeys(value);
      if (ownKeys && ownKeys.length > limits.nodes - nodes + (array ? 1 : 0)) return invalid();
      const fields = Object.getOwnPropertyDescriptors(value);
      const keys = ownKeys ?? Reflect.ownKeys(fields).filter(key => fields[key as string].enumerable);
      account(2); // Container delimiters.
      if (ignoreHidden && keys.some(key => typeof key !== "string" || !key.isWellFormed() || !Object.hasOwn(fields[key], "value"))) return invalid();
      if (array) {
        // Strict capture counts the array's length descriptor; filtered keys contain only indices.
        if (keys.length !== value.length + (ignoreHidden ? 0 : 1)) return invalid();
        const element = (key: string, index: number): JsonValue => {
          const entry = fields[key];
          if (!ignoreHidden && (!entry || !("value" in entry) || !entry.enumerable)) return invalid();
          if (index) account(1);
          return copy(entry.value, depth + 1);
        };
        if (ignoreHidden) {
          if (keys.some((key, i) => key !== String(i))) return invalid();
          return (keys as string[]).map(element);
        }
        const result: JsonValue[] = [];
        for (let i = 0; i < value.length; i++) result.push(element(String(i), i));
        return result;
      }
      const result: Record<string, JsonValue> = Object.create(null);
      let first = true;
      for (const key of keys) {
        if (typeof key !== "string" || !ignoreHidden && !key.isWellFormed()) return invalid();
        if (options.byteMode === "serialized") {
          characters += key.length;
          if (characters > options.maxBytes) return invalid();
        } else {
          if (!first) account(1);
          first = false;
          stringBytes(key);
          account(1); // Key/value colon.
        }
        const entry = fields[key];
        if (!ignoreHidden && (!("value" in entry) || !entry.enumerable)) return invalid();
        result[key] = copy(entry.value, depth + 1);
      }
      return result;
    } finally { active.delete(value); }
  }

  const result = copy(value, 0);
  if (options.byteMode === "serialized" && Buffer.byteLength(stringifyJson(result)) > options.maxBytes) invalid();
  return result;
}
