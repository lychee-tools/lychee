/** Capture only requested capabilities; all unrelated metadata remains caller-owned and unread. */
import { isProxy } from "node:util/types";
import { captureAuditValidator, type AuditValidator } from "./audit-definitions.ts";
import { argument, nonempty, object, properties } from "./value.ts";
import type { AuditSummaryService, ServiceDefinitions } from "./types.ts";
type CapturedAuditService = Pick<AuditSummaryService, "summarizeAudit"> & { readonly validateAudit: AuditValidator };
type CapturedService = Pick<ServiceDefinitions[string], "description" | "createClient"> & CapturedAuditService;
export type CapturedAuditServices = Readonly<Record<string, CapturedAuditService>>;
export type CapturedServices = Readonly<Record<string, CapturedService>>;

export function captureService(input: unknown, clients: true): CapturedService;
export function captureService(input: unknown, clients: boolean): CapturedAuditService;
export function captureService(input: unknown, clients: boolean): CapturedAuditService {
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
  captured.validateAudit = captureAuditValidator(input);
  return Object.freeze(captured) as CapturedAuditService;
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
