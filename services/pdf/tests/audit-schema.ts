import type { AuditEntry } from "@lychee-tools/contract";
import type { createPdfService, PdfAuditEntry } from "@lychee-tools/service-pdf";
import { Compile } from "typebox/compile";

export function compileAuditSchemas(audits: ReturnType<typeof createPdfService>["audits"]) {
  const request = Compile(audits["pdf.request"].payloadSchema);
  const response = Compile(audits["pdf.response"].payloadSchema);
  return (entry: AuditEntry): entry is PdfAuditEntry => {
    const { event, payload } = entry;
    return event === "pdf.request" ? request.Check(payload) : event === "pdf.response" && response.Check(payload);
  };
}
