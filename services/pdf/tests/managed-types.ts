import { createClient, type AuditScope } from "@lychee-tools/contract";
import { createPdfService, type PdfPath } from "@lychee-tools/service-pdf";

async function managedTypes(service: ReturnType<typeof createPdfService>, scope: AuditScope, source: PdfPath) {
  const kind: "write" = service.operations.extract.kind;
  await using client = await createClient({ service, scope, source: "pdf" });
  const extracted: Promise<PdfPath> = client.extract({ source, destination: "out", pages: "1" });
  // @ts-expect-error extraction needs a selection
  void client.extract({ source, destination: "out" });
  // @ts-expect-error a Service declaration is not the host entry point
  void service.createClient;
  // @ts-expect-error a bare recorder is not a source-bound audit callback
  void service.clientFactory(async () => {});
  void kind; void extracted;
}

function auditTypes(audit: Parameters<ReturnType<typeof createPdfService>["clientFactory"]>[0]) {
  const signal: AbortSignal = audit.signal;
  // @ts-expect-error the author cannot replace the signal
  audit.signal = signal;
  void audit({ event: "pdf.request", payload: { operation: "read", callId: "call", request: { path: "input" } } });
  // @ts-expect-error a read request requires a path
  void audit({ event: "pdf.request", payload: { operation: "read", callId: "call", request: { pages: "1" } } });
}
void managedTypes; void auditTypes;
