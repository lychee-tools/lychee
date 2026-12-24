import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { createJobRunner, RunnerError, type ClientsOf, type Job } from "@lychee-tools/runner";
import { createStockSink, createStockSource } from "./services.ts";

const services = {
  source: createStockSource(new Map([["notebook", 3.5], ["pencil", -1]])),
  sink: createStockSink(),
};

function syncStock(sku: string): Job<ClientsOf<typeof services>> {
  return {
    jobId: "sync-stock",
    async execute({ source, sink }, logger) {
      const quantity = await source.read({ sku });
      await logger.info("Stock read", { sku, quantity });
      if (quantity < 0) {
        await logger.error("Negative stock", { sku, quantity });
        throw new Error("Cannot sync negative stock");
      }
      if (quantity < 5) await logger.warning("Low stock", { sku, quantity });
      // The run-local row carries a bin, but the durable audit records only SKU and quantity.
      const stock = { sku, quantity, bin: "A" };
      const row = await sink.save(stock);
      await logger.info("Stock saved", { sku, row });
    },
  };
}

const recordDirectory = process.argv[2];
assert.ok(recordDirectory && isAbsolute(recordDirectory), "Pass an absolute record directory");

async function runExample(recordDirectory: string) {
  const runner = createJobRunner({ recordDirectory, services });
  const completed = await runner.run(syncStock("notebook"));
  assert.equal(completed.status, "completed");
  assert.equal(completed.summary.source.reads, 1);
  assert.deepEqual({ ...completed.summary.sink }, { saved: 1, units: 3.5 });
  assert.deepEqual({ ...completed.logCounts }, { info: 2, warning: 1, error: 0 });

  // An exception from execute is a published failure, not a rejected run() promise.
  const failed = await runner.run(syncStock("pencil"));
  assert.equal(failed.status, "failed");
  assert.equal(failed.errorCode, "JOB_FAILED");
  assert.equal(failed.summary.source.reads, 1);
  assert.deepEqual({ ...failed.summary.sink }, { saved: 0, units: 0 });
  assert.deepEqual({ ...failed.logCounts }, { info: 1, warning: 0, error: 1 });

  const [job] = await runner.listJobs({ jobId: completed.jobId });
  assert.equal(job?.runCount, 2);
  const history = await runner.listRunResults({ jobId: completed.jobId });
  assert.deepEqual(new Set(history.map(result => result.status)), new Set(["completed", "failed"]));
  assert.equal((await runner.getRunResult(failed.runId))?.errorCode, "JOB_FAILED");

  for (const [runId, expected] of [
    [completed.runId, [
      { service: "source", event: "stock.read", payload: { sku: "notebook", quantity: 3.5 } },
      { service: "sink", event: "stock.saved", payload: { sku: "notebook", quantity: 3.5 } },
    ]],
    [failed.runId, [
      { service: "source", event: "stock.read", payload: { sku: "pencil", quantity: -1 } },
    ]],
  ] as const) {
    const audits = [];
    const recordTypes = new Set<string>();
    for await (const record of runner.subscribeRecords({ runId, signal: AbortSignal.timeout(10_000) })) {
      recordTypes.add(record.type);
      if (record.type === "service.audit") audits.push({ service: record.service, event: record.event, payload: structuredClone(record.payload) });
    }
    for (const type of ["job.start", "job.log", "job.end"]) assert.ok(recordTypes.has(type), type);
    assert.deepEqual(audits, expected);
  }
  console.log(completed.jobId, completed.status, failed.status, failed.errorCode);
}

try {
  await runExample(recordDirectory);
} catch (error) {
  // Runner/API and storage errors can reject instead of producing a result.
  if (RunnerError.is(error)) console.error(`Runner error: ${error.code} (${error.phase})`);
  throw error;
}
