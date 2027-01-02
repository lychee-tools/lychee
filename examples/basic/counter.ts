import { createService, type AuditCallback, type AuditEntryOf, type AuditEvents } from "@lychee-tools/contract";

const audits = {
  "counter.read": {
    description: "The counter was read. The required empty payload records the read without recording the counter value.",
    payloadSchema: { type: "object", properties: {}, additionalProperties: false },
  },
} as const satisfies AuditEvents;

type CounterAuditEntry = AuditEntryOf<typeof audits>;
type EmptyRequest = Readonly<Record<string, never>>;
interface CounterClient {
  read(request: EmptyRequest): Promise<number>;
}

export function createCounterService(value: number) {
  return createService({
    description: "Read a scoped counter.",
    audits,
    async clientFactory(audit: AuditCallback<CounterAuditEntry>): Promise<CounterClient> {
      return {
        async read() {
          await audit({ event: "counter.read", payload: {} });
          return value;
        },
      };
    },
    async summarizeAudit(entries) {
      let reads = 0;
      for await (const entry of entries) if (entry.event === "counter.read") reads++;
      return { reads };
    },
    operations: {
      read: {
        description: "Return the current counter.",
        kind: "read",
        inputSchema: { type: "object", properties: {}, additionalProperties: false } as const,
        outputSchema: { type: "number" } as const,
      },
    },
  });
}
