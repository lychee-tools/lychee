import { defineService, type AuditCallback } from "@lychee-tools/contract";

type StockKey = { sku: string };
type Stock = StockKey & { quantity: number };
type ReadEntry = { event: "stock.read"; payload: Stock };
type SavedEntry = { event: "stock.saved"; payload: Stock };

export function createStockSource(inventory: ReadonlyMap<string, number>) {
  return defineService({
    description: "Read the source inventory.",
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
    async summarizeAudit(entries: AsyncIterable<ReadEntry>) {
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
    async summarizeAudit(entries: AsyncIterable<SavedEntry>) {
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
