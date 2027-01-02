import type { AuditEntry } from "@lychee-tools/contract";
import type { createFileSystemService, FileSystemAuditEntry } from "@lychee-tools/service-file-system";
import { Compile } from "typebox/compile";

export function compileAuditSchemas(audits: ReturnType<typeof createFileSystemService>["audits"]) {
  const request = Compile(audits["file-system.request"].payloadSchema);
  const response = Compile(audits["file-system.response"].payloadSchema);
  return (entry: AuditEntry): entry is FileSystemAuditEntry => {
    const { event, payload } = entry;
    return event === "file-system.request" ? request.Check(payload) : event === "file-system.response" && response.Check(payload);
  };
}
