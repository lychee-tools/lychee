/** Capture the closed audit input without reading getters or invoking Proxy traps. */
import { isProxy } from "node:util/types";
import type { JsonValue } from "@lychee-tools/contract";
import { argument, captureJsonObjectPayload, nonempty, properties } from "./value.ts";

export function captureAuditEntry(input: unknown): { event: string; payload?: Record<string, JsonValue> } {
  argument(!isProxy(input));
  const { event, payload } = properties(input, ["event", "payload"]);
  argument(nonempty(event));
  if (payload === undefined) return { event };
  return { event, payload: captureJsonObjectPayload(payload, "INVALID_ARGUMENT", "audit") };
}
