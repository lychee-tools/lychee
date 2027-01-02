import { isProxy } from "node:util/types";
import { GmailAuditError } from "./errors.js";
import type { AuditCallback } from "@lychee-tools/contract";
import type { GmailAuditEntry } from "./types.js";

export function properties(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || isProxy(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError("Gmail configuration must be a plain data object.");
  }
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !keys.includes(key)) throw new TypeError("Gmail configuration contains an unknown field.");
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!("value" in descriptor) || !descriptor.enumerable) throw new TypeError("Gmail configuration accepts only enumerable data properties.");
    result[key] = descriptor.value;
  }
  return result;
}
export function captureAuditSignal(audit: AuditCallback<GmailAuditEntry>): AbortSignal {
  if (typeof audit !== "function" || isProxy(audit)) throw new TypeError("The Gmail audit callback must be a function.");
  const { signal } = audit;
  if (!(signal instanceof AbortSignal) || isProxy(signal)) throw new TypeError("The Gmail audit callback must carry an AbortSignal.");
  return signal;
}
export async function notify(audit: AuditCallback<GmailAuditEntry> | undefined, entry: GmailAuditEntry): Promise<void> {
  if (!audit) return;
  try { await audit(structuredClone(entry)); }
  catch (cause) { throw new GmailAuditError(entry.event === "gmail.request" ? "beforeRequest" : "afterResponse", cause, entry.payload); }
}
