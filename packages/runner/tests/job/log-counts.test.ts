import assert from "node:assert/strict";
import test from "node:test";
import { hangGuardMs } from "../hang-guard.ts";
import { createJobRunner, type JobRunResult } from "../../index.ts";
import { temporaryHistory } from "../fixtures/temporary-history.ts";

test("live publication and rebuild count only persisted business logs for completed and failed Jobs", async t => {
  const { directory: recordDirectory } = await temporaryHistory(t);
  const runner = createJobRunner({ recordDirectory, services: {} });
  const completed = await runner.run({ jobId: "counts", async execute(_clients, log) {
    await log.info("first"); await log.info("second"); await log.warning("warn"); await log.error("error");
  } });
  const failed = await runner.run({ jobId: "counts", async execute(_clients, log) {
    await log.error("business error"); throw new Error("synthetic failure");
  } });
  const diagnostic = await runner.run({ jobId: "counts", async execute() { throw new Error("only runner.log"); } });
  const quiet = await runner.run({ jobId: "counts", async execute() {} });
  assert.equal(completed.status, "completed");
  assert.equal(failed.status, "failed");
  assert.deepEqual(completed.logCounts, { info: 2, warning: 1, error: 1 });
  assert.deepEqual(failed.logCounts, { info: 0, warning: 0, error: 1 });
  assert.deepEqual(diagnostic.logCounts, { info: 0, warning: 0, error: 0 });
  assert.deepEqual(quiet.logCounts, { info: 0, warning: 0, error: 0 });
  const types = [];
  for await (const record of runner.subscribeRecords({ runId: diagnostic.runId, signal: AbortSignal.timeout(hangGuardMs) })) types.push(record.type);
  assert.deepEqual(types, ["job.start", "runner.log", "job.end"]);
  const results: JobRunResult[] = [completed, failed, diagnostic, quiet];
  for (const rebuild of [false, true]) {
    if (rebuild) await runner.rebuildJobResults();
    for (const result of results) assert.deepEqual(await runner.getRunResult(result.runId), result);
  }
});
