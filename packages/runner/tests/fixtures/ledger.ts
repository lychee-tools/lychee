/** Synthetic data boundary for Runner tests that need distinct read-only dependency scopes. */
import { randomUUID } from "node:crypto";
import type { AuditCallback, JsonValue } from "@lychee-tools/contract";
import { fakeClient } from "./disposable.ts";
export type LedgerAuditEntry = { event: "ledger.request" | "ledger.response"; payload: { callId: string; operation: string; request?: { arguments: JsonValue[] }; response?: { status: string; result: JsonValue } } };
export function createLedgerService() {
  return { description: "Synthetic arithmetic", operations: { sumAmounts: {
    kind: "read" as const, description: "Add a list of numbers", inputSchema: { type: "object", required: ["amounts"], properties: { amounts: { type: "array", items: { type: "number" } } }, additionalProperties: false } as const, outputSchema: { type: "string" } as const,
  } }, async createClient(audit: AuditCallback<LedgerAuditEntry>) {
    return fakeClient({ async sumAmounts({ amounts }: { amounts: number[] }) {
      const callId = randomUUID(), operation = "sumAmounts", request = { arguments: [{ amounts }] };
      await audit({ event: "ledger.request", payload: { callId, operation, request } });
      const result = String(amounts.reduce((sum, amount) => sum + amount, 0));
      await audit({ event: "ledger.response", payload: { callId, operation, request, response: { status: "completed", result } } });
      return result;
    } });
  } };
}
export type LedgerClient = Awaited<ReturnType<ReturnType<typeof createLedgerService>["createClient"]>>;
