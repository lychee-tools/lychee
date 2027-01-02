/** Real Runner regression: business JSON field names cannot overwrite or be confused with its envelope. */
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createJobRunner } from "../../index.ts";
import { checkJobRunResult, checkJobSummary } from "../../job/result-schema.ts";
import { temporaryHistory } from "../fixtures/temporary-history.ts";

for (const outcome of ["completed", "failed"] as const) test(`summary envelope-like keys remain business JSON, including ${outcome} history/rebuild`, async t => {
  const f = await temporaryHistory(t); let factories = 0, executes = 0, disposed = 0, writes = 0, summaries = 0;
  const summary = {
    type: "tally", jobId: "project-job", runId: "project-run", conversationId: "project-conversation", inputSequence: 7,
    startedAt: "project start", endedAt: "project end", outcome: outcome === "completed" ? "failed" : "completed", failure: 3,
    summary: { type: "nested", failure: false, jobId: "nested job", runId: "nested run", outcome: null, summary: [-0] },
    approval: { type: "approval.response", callIds: ["project-call"], data: { decision: "approve" } },
  };
  const original = structuredClone(summary);
  const runner = createJobRunner({ recordDirectory: f.directory, services: { capability: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => {
    factories++; return { async write() { writes++; }, async [Symbol.asyncDispose]() { disposed++; } };
  }, summarizeAudit: async records => {
    assert.deepEqual(await Array.fromAsync(records), []); summaries++; return summary;
  } } } });
  const run = await runner.run({ jobId: "actual-job", async execute(_services, log) {
    executes++; await log.info("synthetic business fact"); if (outcome === "failed") throw new Error("synthetic business failure");
  } });
  assert.equal(run.type, "run.result"); assert.equal(run.jobId, "actual-job"); assert.notEqual(run.runId, summary.runId);
  assert.equal(run.status, outcome); assert.notEqual(run.startedAt, summary.startedAt); assert.notEqual(run.endedAt, summary.endedAt);
  assert.equal("conversationId" in run, false); assert.equal("inputSequence" in run, false);
  if (run.status === "failed") assert.deepEqual((({ errorCode, errorMessage }) => ({ code: errorCode, message: errorMessage }))(run), { code: "JOB_FAILED", message: "The job failed." });
  else assert.equal(Object.hasOwn(run, "failure"), false);
  assert.deepEqual(run.summary.capability, original); assert(Object.is(run.summary.capability.summary.summary[0], -0));
  assert(checkJobRunResult(run));
  assert.equal(summaries, 1); assert.deepEqual(await runner.getRunResult(run.runId), run);
  assert.deepEqual(await runner.listRunResults(), [run]);
  const [job] = await runner.listJobs(); assert(checkJobSummary(job)); assert.deepEqual(job.latestResult, run);
  assert.equal(summaries, 1, "get/list must not recompute or create services");
  const path = join(f.directory, "jobs", "actual-job", run.runId + ".jsonl"), raw = await readFile(path);
  const records = raw.toString().trim().split("\n").map(line => JSON.parse(line));
  assert.equal(records.some(record => record.type.startsWith("approval.") || record.type.startsWith("tool.")), false);
  assert.equal(records.some(record => Object.hasOwn(record, "summary")), false);
  const last = records.at(-1);
  assert.equal(last.type, "job.end"); assert.equal(last.status, outcome);
  assert.equal(last.errorCode, run.errorCode); assert.equal(last.errorMessage, run.errorMessage);
  assert.equal(writes, 0); assert.equal(factories, 1); assert.equal(executes, 1); assert.equal(disposed, 1);
  await runner.rebuildJobResults(); assert.equal(summaries, 2);
  assert.deepEqual(await runner.getRunResult(run.runId), run); assert.deepEqual(await runner.listRunResults(), [run]);
  assert.deepEqual((await runner.listJobs())[0].latestResult, run); assert.deepEqual(await readFile(path), raw);
  assert.equal(writes, 0); assert.equal(factories, 1); assert.equal(executes, 1); assert.equal(disposed, 1);
  summary.type = "later mutation"; summary.summary.runId = "later nested mutation"; summary.summary.summary[0] = 99;
  assert.deepEqual(run.summary.capability, original); assert.deepEqual((await runner.getRunResult(run.runId))!.summary.capability, original);
});
