import assert from "node:assert/strict";
import test from "node:test";
import { createAuditScope, createClient, type AuditEntry } from "@lychee-tools/contract";
import { createStockSink, createStockSource } from "../realistic/services.ts";

test("inventory contracts allow fractional quantities", () => {
  const source = createStockSource(new Map());
  const sink = createStockSink();
  assert.equal(source.operations.read.outputSchema.type, "number");
  assert.equal(sink.operations.save.inputSchema.properties.quantity.type, "number");
  assert.equal(source.audits["stock.read"].payloadSchema.properties.quantity.type, "number");
  assert.equal(sink.audits["stock.saved"].payloadSchema.properties.quantity.type, "number");
  assert.equal(sink.audits["stock.saved"].payloadSchema.additionalProperties, false);
});

test("inventory audits project stock facts; failed save acknowledgement faults the scope but does not roll back the append", async () => {
  const audits: { source: string; entry: AuditEntry }[] = [];
  const rows: { sku: string; quantity: number }[] = [];
  const failure = new Error("Recording failed");
  const scopeFailure = { message: "Audit scope acknowledgement failed." };

  // The scope reports the ACK fault on disposal even though the caller catches the original error.
  await assert.rejects(async () => {
    await using scope = createAuditScope({
      async record(source, entry) {
        audits.push({ source, entry });
        if (source === "sink") throw failure;
      },
    });
    const readService = createStockSource(new Map([["bulk", 1.5]]));
    await using source = await createClient({ service: readService, scope, source: "source" });
    await using sink = await createClient({ service: createStockSink(() => rows), scope, source: "sink" });

    await assert.rejects(source.read({ sku: "unknown" }), /Unknown SKU/);
    assert.ok(scope.active);
    assert.equal(await source.read({ sku: "bulk" }), 1.5);
    assert.deepEqual(audits, [{ source: "source", entry: { event: "stock.read", payload: { sku: "bulk", quantity: 1.5 } } }]);

    const row = { sku: "bulk", quantity: 1.5, bin: "A" };
    await assert.rejects(sink.save(row), error => error === failure);
    assert.deepEqual(scope.auditFailure, { source: "sink", cause: failure });
    await assert.rejects(sink.save({ sku: "another", quantity: 1 }), scopeFailure);
    await assert.rejects(source.read({ sku: "bulk" }), scopeFailure);
    assert.deepEqual(rows, [row]);
    assert.deepEqual(audits.slice(1), [{ source: "sink", entry: { event: "stock.saved", payload: { sku: "bulk", quantity: 1.5 } } }]);
  }, scopeFailure);
});
