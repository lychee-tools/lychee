import type { AuditEntry } from "@lychee-tools/contract";
import { isFileSystemErrorCode } from "./protocol.js";

export type FileSystemAuditSummary = { created: number; moved: number; trashed: number; uncertain: number };

function valid(condition: unknown): asserts condition {
  if (!condition) throw new TypeError("Invalid File System audit facts or unsafe cumulative count.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pathCount(paths: unknown): number {
  valid(Array.isArray(paths));
  for (const path of paths) valid(typeof path === "string" && path.length > 0);
  return paths.length;
}

/** Count write effects from a single pass over one registration's audit stream. */
export async function summarizeFileSystemAudit(entries: AsyncIterable<AuditEntry>): Promise<FileSystemAuditSummary> {
  const summary: FileSystemAuditSummary = { created: 0, moved: 0, trashed: 0, uncertain: 0 };
  // Keep both sides so a request arriving after its response adds no uncertainty.
  const calls = new Map<string, "requested" | "responded">();
  for await (const { event, payload } of entries) {
    if (event !== "file-system.request" && event !== "file-system.response") continue;
    valid(isRecord(payload));
    const { callId, operation } = payload;
    valid(typeof callId === "string" && callId.length > 0);
    valid(operation === "list" || operation === "createDirectory" || operation === "move" || operation === "delete");
    if (event === "file-system.request") {
      if (operation !== "list" && !calls.has(callId)) calls.set(callId, "requested");
      continue;
    }

    const { status, code, effects } = payload;
    valid(status === "completed" || (status === "failed" && isFileSystemErrorCode(code)));
    if (operation === "list") continue;
    calls.set(callId, "responded");
    if (operation === "createDirectory") {
      valid(isRecord(effects));
      summary.created += pathCount(effects.created);
      summary.uncertain += pathCount(effects.uncertain);
    } else if (status === "completed") {
      if (operation === "move") summary.moved++;
      else summary.trashed++;
    } else if (code === "IO_FAILED") {
      summary.uncertain++;
    }
  }
  for (const state of calls.values()) if (state === "requested") summary.uncertain++;
  valid(Object.values(summary).every(Number.isSafeInteger));
  return summary;
}
