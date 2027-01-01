import { createService, type AuditCallback, type AuditEntryOf, type AuditEvents } from "@lychee-tools/contract";

const stockProperties = {
  sku: { type: "string", description: "Stock keeping unit identifier." },
  quantity: { type: "number", description: "Quantity in inventory units as supplied, including negative or fractional values." },
} as const;
const stockSchema = { type: "object", properties: stockProperties, required: ["sku", "quantity"], additionalProperties: false } as const;
const readAudits = {
  "stock.read": {
    description: "A quantity was found in the source inventory. An unknown SKU produces no read record.",
    payloadSchema: stockSchema,
  },
} as const satisfies AuditEvents;
const savedAudits = {
  "stock.saved": {
    description: "A row was appended to the run-local collection. The payload records its SKU and quantity; a missing record does not establish that no append occurred.",
    payloadSchema: stockSchema,
  },
} as const satisfies AuditEvents;

type StockKey = { sku: string };
type ReadEntry = AuditEntryOf<typeof readAudits>;
type SavedEntry = AuditEntryOf<typeof savedAudits>;
type Stock = StockKey & { quantity: number };

export function createStockSource(inventory: ReadonlyMap<string, number>) {
  return createService({
    description: "Read the source inventory.",
    audits: readAudits,
    async clientFactory(audit: AuditCallback<ReadEntry>) {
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
        outputSchema: stockProperties.quantity,
      },
    },
  });
}

export function createStockSink(allocateRows: () => Stock[] = () => []) {
  return createService({
    description: "Save inventory rows in a run-local collection.",
    audits: savedAudits,
    async clientFactory(audit: AuditCallback<SavedEntry>) {
      const rows = allocateRows();
      return {
        async save(stock: Stock) {
          const row = rows.push(stock);
          const { sku, quantity } = stock;
          await audit({ event: "stock.saved", payload: { sku, quantity } });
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
        inputSchema: stockSchema,
        outputSchema: { type: "integer" } as const,
      },
    },
  });
}
