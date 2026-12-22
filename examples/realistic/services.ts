import { defineService, type AuditCallback, type AuditEntryOf, type AuditEvents } from "@lychee-tools/contract";

const stockProperties = {
  sku: { type: "string", description: "Stock keeping unit identifier." },
  quantity: { type: "number", description: "Quantity in inventory units as supplied, including negative or fractional values." },
} as const;
const readAudits = {
  "stock.read": {
    description: "A quantity was found in the source inventory. An unknown SKU produces no read record.",
    payloadSchema: { type: "object", properties: stockProperties, required: ["sku", "quantity"], additionalProperties: false },
  },
} as const satisfies AuditEvents;
const savedAudits = {
  "stock.saved": {
    description: "A row was appended to the run-local collection. The payload is the supplied row, not its row number; a missing record does not establish that no append occurred.",
    payloadSchema: { type: "object", properties: stockProperties, required: ["sku", "quantity"] },
  },
} as const satisfies AuditEvents;

type StockKey = { sku: string };
type ReadEntry = AuditEntryOf<typeof readAudits>;
type SavedEntry = AuditEntryOf<typeof savedAudits>;
type Stock = SavedEntry["payload"];

export function createStockSource(inventory: ReadonlyMap<string, number>) {
  return defineService({
    description: "Read the source inventory.",
    audits: readAudits,
    async createClient(audit: AuditCallback<ReadEntry>) {
      return {
        async read({ sku }: StockKey) {
          const quantity = inventory.get(sku);
          if (quantity === undefined) throw new Error(`Unknown SKU: ${sku}`);
          await audit({ event: "stock.read", payload: { sku, quantity } });
          return quantity;
        },
      };
    },
    async summarizeAudit(entries) {
      let reads = 0;
      for await (const entry of entries) if (entry.event === "stock.read") reads++;
      return { reads };
    },
    operations: {
      read: {
        description: "Look up a quantity by SKU.",
        kind: "read",
        inputSchema: { type: "object", required: ["sku"], properties: { sku: { type: "string" } }, additionalProperties: false } as const,
        outputSchema: { type: "integer" } as const,
      },
    },
  });
}

export function createStockSink() {
  return defineService({
    description: "Save inventory rows in a run-local collection.",
    audits: savedAudits,
    async createClient(audit: AuditCallback<SavedEntry>) {
      const rows: Stock[] = [];
      return {
        async save(stock: Stock) {
          const row = rows.push(stock);
          await audit({ event: "stock.saved", payload: stock });
          return row;
        },
      };
    },
    async summarizeAudit(entries) {
      let saved = 0, units = 0;
      for await (const { payload } of entries) {
        saved++;
        units += payload.quantity;
      }
      return { saved, units };
    },
    operations: {
      save: {
        description: "Append stock and return the row number.",
        kind: "write",
        inputSchema: { type: "object", required: ["sku", "quantity"], properties: { sku: { type: "string" }, quantity: { type: "integer" } }, additionalProperties: false } as const,
        outputSchema: { type: "integer" } as const,
      },
    },
  });
}
