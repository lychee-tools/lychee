/** Safe JSON capture for native Responses requests and outputs. */
import { isProxy } from "node:util/types";
import { chatParameterLimits, type JsonValue } from "@lychee-tools/contract";
import type { LlmErrorCode } from "../types.ts";
import { LlmCallError } from "../errors.ts";
import { boundedJsonCapture, captureBoundedJson, type JsonLimits } from "../bounded-json.ts";
import { chatToolLimits, requestJsonLimits } from "../limits.ts";
import { stringifyChatJson } from "./json.ts";
const fail = (code: LlmErrorCode): never => { throw new LlmCallError(code, "Invalid Responses JSON."); };

export const isResponseItemId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}(?![\s\S])/.test(value);

const chatLimits = requestJsonLimits.standard;
// Raw tool root plus type, name, description and optional strict are separate from parameters.
// The sent declaration and body still use the existing wire budgets after projection/fallback.
const rawToolLimits = { ...chatLimits, depth: chatParameterLimits.depth + 1, nodes: chatParameterLimits.nodes + 5 };

export function captureChatJson(input: unknown, code: LlmErrorCode = "INVALID_REQUEST", limits: JsonLimits = chatLimits): JsonValue {
  return captureBoundedJson(input, code, limits);
}

/** Read the bounded array shell without walking the source schemas or invoking accessors. */
export function chatToolEntries(input: unknown): unknown[] {
  if (isProxy(input) || !Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype || input.length > chatToolLimits.declarations) return fail("INVALID_REQUEST");
  const fields = Object.getOwnPropertyDescriptors(input);
  const keys = Reflect.ownKeys(fields).filter(key => fields[key as string].enumerable);
  if (keys.length !== input.length || keys.some((key, index) => key !== String(index) || !Object.hasOwn(fields[key], "value"))) {
    return fail("INVALID_REQUEST");
  }
  return keys.map(key => fields[key as string].value as unknown);
}

/** Charge only prepared tools to the wire budget, streaming them into the same bounded copy as input. */
export function captureChatBody(fields: Record<string, unknown>, tools: readonly unknown[], prepare: (tool: JsonValue) => unknown) {
  const capture = boundedJsonCapture("INVALID_REQUEST", chatLimits);
  const body = capture.copy({ ...fields, tools: [] }, 0) as Record<string, JsonValue>;
  const sent = body.tools as JsonValue[];
  // Charge the complete declaration only after preparation, including any non-strict fallback.
  for (const raw of tools) {
    const tool = capture.copy(prepare(captureChatJson(raw, "INVALID_REQUEST", rawToolLimits)), 2);
    if (Buffer.byteLength(stringifyChatJson(tool)) > chatToolLimits.preparedBytes) fail("INVALID_REQUEST");
    sent.push(tool);
  }
  return capture.finish(body);
}
