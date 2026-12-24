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
    let created = 0, uncertain = 0;
    if (operation === "createDirectory") {
      valid(isRecord(effects));
      created = pathCount(effects.created);
      uncertain = pathCount(effects.uncertain);
    } else if (status === "failed" && code === "IO_FAILED") {
      uncertain = 1;
    }

    // Runner allows repeated copies of the same response for a call.
    if (calls.get(callId) === "responded") continue;
    calls.set(callId, "responded");
    summary.created += created;
    summary.uncertain += uncertain;
    if (status === "completed") {
      if (operation === "move") summary.moved++;
      if (operation === "delete") summary.trashed++;
    }
  }
  for (const state of calls.values()) if (state === "requested") summary.uncertain++;
  valid(Object.values(summary).every(Number.isSafeInteger));
  return summary;
}
