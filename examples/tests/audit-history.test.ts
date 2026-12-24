import assert from "node:assert/strict";
import { chmod, cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJobRunner } from "@lychee-tools/runner";
import { createCounterService } from "../basic/counter.ts";
import { createStockSink, createStockSource } from "../realistic/services.ts";

test("current reducers rebuild results from pre-declaration Counter and Stock records", async t => {
  const recordDirectory = await mkdtemp(join(tmpdir(), "lychee-audit-history-"));
  t.after(() => rm(recordDirectory, { recursive: true, force: true }));
  // Job JSONL captured from the unmodified examples at 4d4cb67 (#80), with stack paths shortened.
  const fixture = fileURLToPath(new URL("fixtures/legacy-job-audits/", import.meta.url));
  await cp(fixture, recordDirectory, { recursive: true });
  // Git checkouts do not preserve the private modes required by the record store.
  for (const entry of await readdir(recordDirectory, { recursive: true, withFileTypes: true })) {
    await chmod(join(entry.parentPath, entry.name), entry.isDirectory() ? 0o700 : 0o600);
  }
  const counter = createJobRunner({ recordDirectory, services: { counter: createCounterService(0) } });
  const stock = createJobRunner({ recordDirectory, services: {
    source: createStockSource(new Map()), sink: createStockSink(),
  } });

  for (const [runner, jobId, count] of [[counter, "read-counter", 1], [stock, "sync-stock", 2]] as const) {
    const archived = await runner.listRunResults({ jobId });
    assert.equal(archived.length, count);
    await rm(join(recordDirectory, "results", "jobs", `${jobId}.jsonl`));
    await runner.rebuildJobResults({ jobId });
    assert.deepEqual(await runner.listRunResults({ jobId }), archived);
  }
});

test("inventory contracts allow fractional quantities", () => {
  const source = createStockSource(new Map());
  const sink = createStockSink();
  assert.equal(source.operations.read.outputSchema.type, "number");
  assert.equal(sink.operations.save.inputSchema.properties.quantity.type, "number");
  assert.equal(source.audits["stock.read"].payloadSchema.properties.quantity.type, "number");
  assert.equal(sink.audits["stock.saved"].payloadSchema.properties.quantity.type, "number");
  assert.equal(sink.audits["stock.saved"].payloadSchema.additionalProperties, false);
});

test("inventory audits project stock facts and a failed save acknowledgement does not roll back the append", async () => {
  const sourceAudits: unknown[] = [];
  const source = await createStockSource(new Map([["bulk", 1.5]])).createClient(async entry => { sourceAudits.push(entry); });
  await assert.rejects(source.read({ sku: "unknown" }), /Unknown SKU/);
  assert.equal(await source.read({ sku: "bulk" }), 1.5);
  assert.deepEqual(sourceAudits, [{ event: "stock.read", payload: { sku: "bulk", quantity: 1.5 } }]);

  const savedAudits: unknown[] = [];
  const failure = new Error("Recording failed");
  const sink = await createStockSink().createClient(async entry => {
    savedAudits.push(entry);
    if (savedAudits.length === 1) throw failure;
  });
  const row = { sku: "bulk", quantity: 1.5, bin: "A" };
  await assert.rejects(sink.save(row), error => error === failure);
  assert.deepEqual(savedAudits, [{ event: "stock.saved", payload: { sku: "bulk", quantity: 1.5 } }]);
  assert.equal(await sink.save({ sku: "another", quantity: 1 }), 2);
});
