import { isProxy } from "node:util/types";
import { Compile } from "typebox/compile";
import { gmailSearchRequestSchema, gmailThreadRequestSchema } from "./contracts.js";
import { fail } from "./errors.js";

const requests = { search: Compile(gmailSearchRequestSchema), thread: Compile(gmailThreadRequestSchema) };

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("INVALID_RESPONSE");
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail("INVALID_RESPONSE");
  if (Object.values(Object.getOwnPropertyDescriptors(value)).some(d => !("value" in d))) fail("INVALID_RESPONSE");
  return value as Record<string, unknown>;
}
export function list(value: unknown): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) fail("INVALID_RESPONSE");
  const fields = Object.getOwnPropertyDescriptors(value);
  for (let i = 0; i < value.length; i++) {
    if (!fields[i] || !("value" in fields[i])) fail("INVALID_RESPONSE");
  }
  return value;
}
export function text(value: unknown): string {
  if (typeof value !== "string" || !value.isWellFormed()) fail("INVALID_RESPONSE");
  return value;
}
export function nonempty(value: unknown): string {
  const result = text(value);
  if (!result.trim()) fail("INVALID_RESPONSE");
  return result;
}
export function optionalText(value: unknown): string { return value == null ? "" : text(value); }

// WHATWG URLs normalize these path segments even when percent-encoded.
export function isDotPathSegment(value: string): boolean { return value === "." || value === ".."; }

/** Capture exactly one closed data object without running getters, proxies or conversion hooks. */
export function requestArgument(operation: "search" | "thread", value: unknown, count: number): string {
  if (count !== 1 || !value || typeof value !== "object" || isProxy(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail("INVALID_REQUEST");
  const key = operation === "search" ? "query" : "threadId";
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 1 || keys[0] !== key) fail("INVALID_REQUEST");
  const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
  if (!("value" in descriptor) || !descriptor.enumerable) fail("INVALID_REQUEST");
  const captured = { [key]: descriptor.value };
  if (!requests[operation].Check(captured)) fail("INVALID_REQUEST");
  argument(descriptor.value, 1);
  if (operation === "thread" && isDotPathSegment(descriptor.value)) fail("INVALID_REQUEST");
  return descriptor.value;
}

export function argument(value: unknown, count: number): asserts value is string {
  if (count !== 1 || typeof value !== "string" || !value.trim() || !value.isWellFormed()) fail("INVALID_REQUEST");
}
