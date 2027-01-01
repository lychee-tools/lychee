/** Detach model-visible data at native settlement, before forwarding it across Promise boundaries. */
import type { JsonValue } from "@lychee-tools/contract";
import { conversationJson } from "./json.ts";

const invalidResults = new WeakSet<object>();
class InvalidOperationResult extends Error {
  constructor(cause: unknown) {
    super("Invalid Service operation result.", { cause });
    invalidResults.add(this);
  }
}

export function isInvalidOperationResult(cause: unknown): cause is InvalidOperationResult {
  return typeof cause === "object" && cause !== null && invalidResults.has(cause);
}

export function captureOperationResult(result: unknown, reject?: (cause: unknown) => never): Promise<JsonValue> {
  function capture(value: unknown) {
    try { return conversationJson(value, 100_000_000); }
    catch (cause) { throw new InvalidOperationResult(cause); }
  }
  try {
    // Do not read a thenable's `then` or assimilate a synchronous result.
    return Promise.prototype.then.call(result, capture, reject) as Promise<JsonValue>;
  } catch (cause) { throw new InvalidOperationResult(cause); }
}
