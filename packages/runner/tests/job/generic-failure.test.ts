/** Generic service failure outcomes, safe diagnostics and the closed public failure contract. */
import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createJobRunner } from "../../index.ts";
import { checkRunResult } from "../result-check.ts";
import { checkJobRunResult, checkJobSummary } from "../../job/result-schema.ts";
import { checkFixtureRecord as checkRunRecord } from "../record-check.ts";
import { fixture, code } from "../fixtures.ts";
import { jobResult, jobFailure } from "./assertions.ts";

for (const kind of ["ordinary", "labelled", "accessor", "proxy", "undefined"] as const) test(`any service disposal rejection becomes a recorded generic failure (${kind})`, async t => {
  const f = await fixture(t); let reads = 0;
  const errors = {
    ordinary: new Error("ORIGINAL_SERVICE_CAUSE"),
    labelled: Object.assign(new Error("LABELLED_SERVICE_CAUSE"), { code: "MESSAGE_FAILED" }),
    accessor: { get code() { reads++; return "MESSAGE_FAILED"; } },
    proxy: new Proxy(new Error("proxy cause"), { get() { reads++; throw new Error("trap"); }, ownKeys() { reads++; throw new Error("trap"); } }),
    undefined,
  };
  const payload = { code: "MESSAGE_FAILED", triggers: ["business.payload"], nested: { type: "message.response", failure: { code: "MESSAGE_FAILED" } } };
  const runner = createJobRunner({ recordDirectory: f.directory, services: { service: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => ({ [Symbol.asyncDispose](): Promise<void> { throw errors[kind]; } }) } } });
  const result = jobResult(await runner.run({ jobId: "generic", async execute(_services, log) { await log.info("MESSAGE_FAILED", payload); } }));
  assert.equal(jobFailure(result).code, "JOB_FAILED"); assert.equal(reads, 0);
  assert.deepEqual(await runner.getRunResult(result.runId), result);
  const rows = await Array.fromAsync(runner.subscribeRecords({ runId: result.runId, signal: new AbortController().signal }));
  const business = rows.find(row => row.type === "job.log" && row.level === "info"); assert.ok(business?.type === "job.log"); assert.deepEqual(business.payload, payload);
  assert.equal(rows.at(-1)?.type, "job.end");
  const cleanup = rows.find(row => row.type === "runner.log" && row.level === "error" && row.event === "service.dispose_failed"); assert.ok(cleanup);
  if (kind === "ordinary") assert.match(JSON.stringify(cleanup), /ORIGINAL_SERVICE_CAUSE/);
});

test("public result, summary and record validation reject unsupported failure codes, and history has no compatibility reader", async t => {
  const f = await fixture(t);
  const runner = createJobRunner({ recordDirectory: f.directory, services: { other: { description: "Synthetic scoped test service.", audits: {}, clientFactory: async () => ({ async [Symbol.asyncDispose]() { throw new Error("cleanup"); } }) } } });
  const result = jobResult(await runner.run({ jobId: "closed-failure", async execute() {} }));
  assert.equal(jobFailure(result).code, "JOB_FAILED"); assert.ok(checkRunResult(result));
  const [summary] = await runner.listJobs(); assert.ok(checkJobSummary(summary));
  const rows = await Array.fromAsync(runner.subscribeRecords({ runId: result.runId, signal: new AbortController().signal }));
  const terminal = rows.at(-1); assert.ok(terminal?.type === "job.end");
  const obsolete = { ...result, failure: { code: "MESSAGE_FAILED", message: "obsolete fixture" } };
  assert.equal(checkRunResult(obsolete), false); assert.equal(checkJobRunResult(obsolete), false);
  assert.equal(checkJobSummary({ ...summary, latestResult: obsolete }), false);
  assert.equal(checkRunRecord({ ...terminal, data: { status: "failed", failure: obsolete.failure } }), false);
  await writeFile(join(f.directory, "results", "jobs", "closed-failure.jsonl"), JSON.stringify(obsolete) + "\n", { mode: 0o600 });
  await assert.rejects(runner.getRunResult(result.runId), code("INVALID_DATA"));
  await writeFile(join(f.directory, "results", "jobs", "closed-failure.jsonl"), JSON.stringify(result) + "\n", { mode: 0o600 });
  assert.deepEqual(await runner.getRunResult(result.runId), result);
});
