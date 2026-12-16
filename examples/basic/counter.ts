import { Type } from "typebox";
import { defineService, type AuditCallback } from "@lychee-tools/contract";

type EmptyRequest = Readonly<Record<string, never>>;
type CounterAuditEntry = { event: "counter.read"; payload: Record<string, never> };
interface CounterClient {
  read(request: EmptyRequest): Promise<number>;
}

export function createCounterService(value: number) {
  return defineService({
    description: "Read a scoped counter.",
    async createClient(audit: AuditCallback<CounterAuditEntry>): Promise<CounterClient> {
      return {
        async read() {
          await audit({ event: "counter.read", payload: {} });
          return value;
        },
      };
    },
    async summarizeAudit(entries: AsyncIterable<CounterAuditEntry>) {
      let reads = 0;
      for await (const entry of entries) if (entry.event === "counter.read") reads++;
      return { reads };
    },
    operations: {
      read: {
        description: "Return the current counter.",
        kind: "read",
        inputSchema: Type.Unsafe<EmptyRequest>(Type.Object({}, { additionalProperties: false })),
        outputSchema: Type.Number(),
      },
    },
  });
}
