/** Capture only requested capabilities; all unrelated metadata remains caller-owned and unread. */
import { isProxy } from "node:util/types";
import { argument, nonempty, object, properties } from "./value.ts";
import type { AuditSummaryService } from "./types.ts";
import type { Service } from "@lychee-tools/contract";
export type CapturedAuditServices = Readonly<Record<string, AuditSummaryService>>;
export type CapturedServices = Readonly<Record<string, Service<object>>>;

export function captureService(input: unknown, clients: true): Service<object>;
export function captureService(input: unknown, clients: boolean): AuditSummaryService;
export function captureService(input: unknown, clients: boolean): AuditSummaryService {
  argument(object(input) && [Object.prototype, null].includes(Object.getPrototypeOf(input)));
  const captured: Record<string, unknown> = Object.create(null);
  if (clients) {
    const field = Object.getOwnPropertyDescriptor(input, "description");
    argument(field && field.enumerable && "value" in field && nonempty(field.value));
    captured.description = field.value;
  }
  for (const member of clients ? ["createClient", "summarizeAudit"] : ["summarizeAudit"]) {
    const descriptor = Object.getOwnPropertyDescriptor(input, member);
    if (!descriptor && member !== "createClient") continue;
    argument(descriptor && descriptor.enumerable && "value" in descriptor
      && typeof descriptor.value === "function" && !isProxy(descriptor.value));
    captured[member] = descriptor.value;
  }
  return Object.freeze(captured);
}

export function captureServices(input: unknown, clients: true): CapturedServices;
export function captureServices(input: unknown, clients: false): CapturedAuditServices;
export function captureServices(input: unknown, clients: boolean): CapturedAuditServices {
  argument(object(input) && [Object.prototype, null].includes(Object.getPrototypeOf(input)));
  const keys = Reflect.ownKeys(input);
  argument(keys.every((key): key is string => typeof key === "string" && key.isWellFormed()));
  const entries = properties(input, keys);
  const definitions: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    // In maintenance mode even the createClient descriptor is completely ignored.
    definitions[key] = captureService(entries[key], clients);
  }
  // The registered audit owner is the type-trust boundary for its captured entry stream.
  return Object.freeze(definitions) as CapturedAuditServices;
}
