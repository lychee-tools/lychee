import { createClient, type AuditScope } from "@lychee-tools/contract";
import { createFileSystemService, type FileSystemEntry } from "@lychee-tools/service-file-system";

async function managedTypes(service: ReturnType<typeof createFileSystemService>, scope: AuditScope) {
  const kind: "read" = service.operations.list.kind;
  await using client = await createClient({ service, scope, source: "files" });
  const listed: Promise<FileSystemEntry[]> = client.list({ path: "" });
  // @ts-expect-error paths are strings
  void client.list({ path: 1 });
  // @ts-expect-error a Service declaration is not the host entry point
  void service.createClient;
  // @ts-expect-error a bare recorder is not a source-bound audit callback
  void service.clientFactory(async () => {});
  void kind; void listed;
}

function auditTypes(audit: Parameters<ReturnType<typeof createFileSystemService>["clientFactory"]>[0]) {
  const signal: AbortSignal = audit.signal;
  // @ts-expect-error the author cannot replace the signal
  audit.signal = signal;
  void audit({ event: "file-system.request", payload: { operation: "list", path: "", callId: "call" } });
  // @ts-expect-error a list request requires a path
  void audit({ event: "file-system.request", payload: { operation: "list", callId: "call" } });
}
void managedTypes; void auditTypes;
