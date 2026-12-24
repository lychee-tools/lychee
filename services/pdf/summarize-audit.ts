import type { AuditEntry } from "@lychee-tools/contract";
import { isPdfErrorCode, limits, type WriteOperation } from "./protocol.js";

export type PdfAuditSummary = { created: number; uncertain: number };

function valid(condition: unknown): asserts condition {
  if (!condition) throw new TypeError("Invalid PDF audit facts or unsafe cumulative count.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function destinationCount(operation: WriteOperation, request: unknown): number {
  valid(isRecord(request));
  if (operation !== "split") {
    valid(isNonemptyString(request.destination));
    return 1;
  }
  const { parts } = request;
  valid(Array.isArray(parts) && parts.length >= 2 && parts.length <= limits.items);
  for (const part of parts) valid(isRecord(part) && isNonemptyString(part.destination));
  return parts.length;
}

/** Count write effects from a single pass over one registration's audit stream. */
export async function summarizePdfAudit(entries: AsyncIterable<AuditEntry>): Promise<PdfAuditSummary> {
  const summary: PdfAuditSummary = { created: 0, uncertain: 0 };
  // A response (zero pending destinations) supersedes a request in either order.
  const pendingDestinations = new Map<string, number>();
  for await (const { event, payload } of entries) {
    if (event !== "pdf.request" && event !== "pdf.response") continue;
    valid(isRecord(payload));
    const { callId, operation } = payload;
    valid(isNonemptyString(callId));
    const read = operation === "countPages" || operation === "read";
    valid(read || operation === "split" || operation === "extract" || operation === "merge");
    if (event === "pdf.request") {
      if (!read) {
        const count = destinationCount(operation, payload.request);
        if (!pendingDestinations.has(callId)) pendingDestinations.set(callId, count);
      }
      continue;
    }

    const { status, code, effects } = payload;
    valid(status === "completed" || (status === "failed" && isPdfErrorCode(code)));
    if (read) continue;
    valid(isRecord(effects) && Array.isArray(effects.created) && Array.isArray(effects.uncertain));
    for (const output of effects.created) valid(isRecord(output) && isNonemptyString(output.path) && isNonemptyString(output.ctime));
    for (const path of effects.uncertain) valid(isNonemptyString(path));

    // A zero entry means this call's response already contributed its effects.
    if (pendingDestinations.get(callId) === 0) continue;
    pendingDestinations.set(callId, 0);
    summary.created += effects.created.length;
    summary.uncertain += effects.uncertain.length;
  }
  for (const count of pendingDestinations.values()) summary.uncertain += count;
  valid(Object.values(summary).every(Number.isSafeInteger));
  return summary;
}
