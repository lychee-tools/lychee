import assert from "node:assert/strict";
import test from "node:test";
import { tmpdir } from "node:os";
import type { AuditEntry } from "@lychee-tools/contract";
import { createFileSystemService, summarizeFileSystemAudit, type FileSystemAuditEntry, type FileSystemAuditSummary } from "@lychee-tools/service-file-system";
import { compileAuditSchemas } from "./audit-schema.ts";

const ctime = "2026-01-01T00:00:00.000000000Z";

async function* stream(...entries: AuditEntry[]) {
  for (const entry of entries) {
    Object.freeze(entry.payload);
    yield Object.freeze(entry);
  }
}

function request(payload: Extract<FileSystemAuditEntry, { event: "file-system.request" }>["payload"]): FileSystemAuditEntry {
  return { event: "file-system.request", payload };
}

function response(payload: Extract<FileSystemAuditEntry, { event: "file-system.response" }>["payload"]): FileSystemAuditEntry {
  return { event: "file-system.response", payload };
}

test("File System audit summary has all counts even with no entries", async () => {
  const expected: FileSystemAuditSummary = { created: 0, moved: 0, trashed: 0, uncertain: 0 };
  assert.deepEqual(await summarizeFileSystemAudit(stream()), expected);
});

test("File System audit summary counts frozen write effects, including one-sided and unordered calls", async () => {
  const records: AuditEntry[] = [
    request({ callId: "mkdir", operation: "createDirectory", path: "a/b", parents: true }),
    response({ callId: "mkdir", operation: "createDirectory", status: "completed", effects: Object.freeze({ created: ["a", "a/b"], uncertain: [] }) }),
    { event: "file-system.response", payload: {
      callId: "partial", operation: "createDirectory", status: "failed", code: "IO_FAILED",
      effects: Object.freeze({ created: Object.freeze(["c"]), uncertain: Object.freeze(["c/d"]) }),
    } },
    response({ callId: "no-effect", operation: "createDirectory", status: "failed", code: "ALREADY_EXISTS", effects: { created: [], uncertain: [] } }),
    response({ callId: "move", operation: "move", status: "completed", ctime }),
    request({ callId: "move", operation: "move", path: "old", ctime, destination: "new" }),
    response({ callId: "trash", operation: "delete", status: "completed" }),
    request({ callId: "move-io", operation: "move", path: "file", ctime, destination: "other" }),
    response({ callId: "move-io", operation: "move", status: "failed", code: "IO_FAILED" }),
    response({ callId: "trash-io", operation: "delete", status: "failed", code: "IO_FAILED" }),
    request({ callId: "stale", operation: "delete", path: "file", ctime }),
    response({ callId: "stale", operation: "delete", status: "failed", code: "REVALIDATE" }),
    request({ callId: "missing-move", operation: "move", path: "file", ctime, destination: "other" }),
    request({ callId: "missing-trash", operation: "delete", path: "file", ctime }),
    request({ callId: "missing-mkdir", operation: "createDirectory", path: "x/y/z", parents: true }),
    request({ callId: "list", operation: "list", path: "" }),
    response({ callId: "list-fault", operation: "list", status: "failed", code: "IO_FAILED" }),
  ];
  const service = createFileSystemService(tmpdir());
  assert.ok(records.every(compileAuditSchemas(service.audits)));
  const result = await service.summarizeAudit(stream(...records, { event: "file-system.other" }));
  assert.deepEqual(result, { created: 3, moved: 1, trashed: 1, uncertain: 6 });
});

test("File System audit summary counts replayed responses once per call", async () => {
  const move = response({ callId: "move", operation: "move", status: "completed", ctime });
  const trash = response({ callId: "trash", operation: "delete", status: "completed" });
  const unconfirmed = response({ callId: "unconfirmed", operation: "move", status: "failed", code: "IO_FAILED" });
  const partial = response({
    callId: "partial", operation: "createDirectory", status: "failed", code: "IO_FAILED",
    effects: { created: ["a"], uncertain: ["a/b"] },
  });
  const missing = request({ callId: "missing", operation: "move", path: "old", ctime, destination: "new" });
  const records = [
    move, trash, unconfirmed, partial, missing,
    request({ callId: "move", operation: "move", path: "old", ctime, destination: "new" }),
    ...[move, trash, unconfirmed, partial, missing].map(entry => structuredClone(entry)),
    response({ callId: "another-move", operation: "move", status: "completed", ctime }),
  ];
  assert.ok(records.every(compileAuditSchemas(createFileSystemService(tmpdir()).audits)));
  assert.deepEqual(await summarizeFileSystemAudit(stream(...records)), { created: 1, moved: 2, trashed: 1, uncertain: 3 });
});

test("File System audit schemas require operation-specific evidence and reject unrelated fields", () => {
  const conforms = compileAuditSchemas(createFileSystemService(tmpdir()).audits);
  for (const entry of [
    { event: "file-system.request", payload: { callId: "", operation: "list", path: "" } },
    { event: "file-system.request", payload: { callId: "id", operation: "list", path: "", parents: true } },
    { event: "file-system.request", payload: { callId: "id", operation: "move", path: "old", ctime } },
    { event: "file-system.response", payload: { callId: "id", operation: "list", status: "completed", entryCount: -1 } },
    { event: "file-system.response", payload: { callId: "id", operation: "move", status: "completed" } },
    { event: "file-system.response", payload: { callId: "id", operation: "createDirectory", status: "failed", code: "IO_FAILED" } },
    { event: "file-system.response", payload: { callId: "id", operation: "delete", status: "failed", code: "unknown" } },
  ]) assert.equal(conforms(entry), false, JSON.stringify(entry));
});

test("File System audit summary rejects malformed native audit facts", async () => {
  for (const entry of [
    { event: "file-system.request" },
    { event: "file-system.request", payload: { callId: "", operation: "move" } },
    { event: "file-system.request", payload: { callId: "id", operation: "unknown" } },
    { event: "file-system.response", payload: { callId: "id", operation: "move", status: "cancelled" } },
    { event: "file-system.response", payload: { callId: "id", operation: "delete", status: "failed", code: "typo" } },
    { event: "file-system.response", payload: { callId: "id", operation: "createDirectory", status: "completed" } },
    { event: "file-system.response", payload: {
      callId: "id", operation: "createDirectory", status: "completed", effects: { created: [1], uncertain: [] },
    } },
  ]) await assert.rejects(summarizeFileSystemAudit(stream(entry)), TypeError);
});
