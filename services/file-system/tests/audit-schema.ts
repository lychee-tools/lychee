import type { AuditEntry } from "@lychee-tools/contract";
import type { createFileSystemService } from "@lychee-tools/service-file-system";
import { Compile } from "typebox/compile";

export function compileAuditSchemas(audits: ReturnType<typeof createFileSystemService>["audits"]) {
  const request = Compile(audits["file-system.request"].payloadSchema);
  const response = Compile(audits["file-system.response"].payloadSchema);
  return ({ event, payload }: AuditEntry) =>
    event === "file-system.request" ? request.Check(payload) : event === "file-system.response" && response.Check(payload);
}
