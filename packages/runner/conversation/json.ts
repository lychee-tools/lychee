/** Bounded conversation JSON capture; its annotation and number rules are specific to this contract. */
import { captureJson } from "../json-capture.ts";
import { error } from "../errors.ts";
import type { RunnerErrorCode } from "../types.ts";
import type { JsonValue } from "@lychee-tools/contract";

/** Freeze a safely captured JSON value without reinterpreting its fields. */
export function freezeJson(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freezeJson(child);
  Object.freeze(value);
}

export function conversationJson(value: unknown, maxBytes: number, code: RunnerErrorCode = "INVALID_ARGUMENT", limits = { nodes: 100_000, depth: 128 }): JsonValue {
  return captureJson(value, { hidden: "ignore", limits, byteMode: "serialized", maxBytes,
    invalid: () => { throw error(code, "conversation.capture"); } });
}
