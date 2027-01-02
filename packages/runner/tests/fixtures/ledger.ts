/** Synthetic data boundary for Runner tests that need distinct read-only dependency scopes. */
import { randomUUID } from "node:crypto";
import { event, payload as auditPayload, text } from "./audit-events.ts";
import type { AuditCallback, AuditEntryOf } from "@lychee-tools/contract";
import { fakeClient } from "./disposable.ts";
const request = auditPayload({ arguments: { type: "array", items: {} } }, ["arguments"]);
const ledgerCall = { callId: text, operation: text, request };
export const ledgerAudits = {
  "ledger.request": event("Prepared a synthetic arithmetic call.", auditPayload(ledgerCall, ["callId", "operation", "request"])),
  "ledger.response": event("Finished a synthetic arithmetic call.", auditPayload({
    ...ledgerCall, response: auditPayload({ status: { const: "completed" }, result: text }, ["status", "result"]),
  }, ["callId", "operation", "request", "response"])),
};
export type LedgerAuditEntry = AuditEntryOf<typeof ledgerAudits>;
export function createLedgerService() {
  return { description: "Synthetic arithmetic", audits: ledgerAudits, operations: { sumAmounts: {
    kind: "read" as const, description: "Add a list of numbers", inputSchema: { type: "object", required: ["amounts"], properties: { amounts: { type: "array", items: { type: "number" } } }, additionalProperties: false } as const, outputSchema: { type: "string" } as const,
  } }, async clientFactory(audit: AuditCallback<LedgerAuditEntry>) {
    return fakeClient({ async sumAmounts({ amounts }: { amounts: number[] }) {
      const callId = randomUUID(), operation = "sumAmounts", request = { arguments: [{ amounts }] };
      await audit({ event: "ledger.request", payload: { callId, operation, request } });
      const result = String(amounts.reduce((sum, amount) => sum + amount, 0));
      await audit({ event: "ledger.response", payload: { callId, operation, request, response: { status: "completed", result } } });
      return result;
    } });
  } };
}
export type LedgerClient = Awaited<ReturnType<ReturnType<typeof createLedgerService>["clientFactory"]>>;
