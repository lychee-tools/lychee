/** Serialize Error text for tool results, separately from private diagnostic/log policies. */
import { isNativeError, isProxy } from "node:util/types";
import type { ConversationToolResult } from "./contracts.ts";
import type { ObserveServiceCall } from "../services.ts";
import { diagnostic } from "../diagnostic.ts";
import type { LogPayload } from "../types.ts";

const failures = new WeakMap<object, { diagnostic: LogPayload; response: ConversationToolResult }>();
function snapshot(cause: unknown) { return cause !== null && typeof cause === "object" ? failures.get(cause) : undefined; }

/** A private per-call token carries the snapshots through Runner, never through the Service. */
export function captureServiceFailure<T>(observe: ObserveServiceCall, invoke: () => Promise<T>): Promise<T> {
  let failure: { cause: unknown; token: object } | undefined;
  return observe(invoke, cause => {
    const token = {};
    failures.set(token, { diagnostic: diagnostic(cause), response: publicToolFailure(cause) });
    failure = { cause, token };
  }).catch(cause => { throw failure && Object.is(failure.cause, cause) ? failure.token : cause; });
}

export function conversationDiagnostic(cause: unknown): LogPayload {
  return snapshot(cause)?.diagnostic ?? diagnostic(cause);
}

/** Data-property lookup only; inherited Error/TypeError names work without invoking accessors. */
export function errorString(value: unknown, key: "name" | "message" | "stack", limit: number): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  let current: object | null = value;
  for (let step = 0; current && step < 32; step++) {
    if (isProxy(current)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) return "value" in descriptor && typeof descriptor.value === "string"
      ? descriptor.value.slice(0, limit).toWellFormed() : undefined;
    current = Object.getPrototypeOf(current);
  }
  return undefined;
}
/** Also accepts the SDK's decoded error DTO; no field other than name/message is copied. */
export function captureErrorFields(value: unknown): { name: string; message: string } {
  return { name: errorString(value, "name", 256) ?? "Error",
    message: errorString(value, "message", 1024) ?? "Error message is unavailable." };
}
/** Capture synchronously at catch, before awaiting admitted work or diagnostics. */
export function publicToolFailure(cause: unknown): ConversationToolResult {
  return snapshot(cause)?.response ?? { status: "failed", result: isNativeError(cause) && !isProxy(cause) ? captureErrorFields(cause)
    : { name: "NonError", message: "Thrown value is not a readable Error." } };
}
/** pi-codemode carries host Error.message only; embed the original Error name in that text. */
export function guestFailureMessage(cause: unknown): string {
  const result = publicToolFailure(cause).result as { name: string; message: string };
  return `${result.name}: ${result.message}`;
}
