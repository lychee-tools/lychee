/** Generic derived-data boundary. Project field semantics are deliberately not validated here. */
import { copyJson } from "./value.ts";
import { stringifyJson } from "./json.ts";
import { error } from "./errors.ts";
import type { JsonValue } from "@lychee-tools/contract";
export const summaryLimits = { depth: 128, nodes: 100_000, bytes: 1_000_000 } as const;
export function captureSummary<TSummary extends JsonValue>(value: TSummary): TSummary {
  const captured = copyJson(value, "INVALID_DATA", "summarize_run", summaryLimits);
  const encoded = stringifyJson(captured);
  if (Buffer.byteLength(encoded) > summaryLimits.bytes) throw error("INVALID_DATA", "summarize_run");
  // Match JSONL reader prototypes as well as values (including -0); no caller code is invoked.
  // The generic is a static project interpretation, not project schema certification.
  return JSON.parse(encoded) as TSummary;
}
export function summaryIsSafe(value: JsonValue): boolean {
  try { captureSummary(value); return true; } catch { return false; }
}
