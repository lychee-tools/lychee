/** Job shares the same source-to-result timestamp boundary as Conversation; raw bytes remain authoritative. */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkFixtureRecord as checkRunRecord } from "../record-check.ts";
import { checkJobRunResult, checkJobSummary } from "../../job/result-schema.ts";
import { clock } from "../../clock.ts";
import { stringifyJson } from "../../json.ts";
import { fixture, job } from "../fixtures.ts";

const seconds = "2026-01-01T00:00:00Z", milliseconds = "2026-01-01T00:00:00.000Z";
for (const [startedAt, endedAt] of [
  [seconds, milliseconds], [milliseconds, seconds], [seconds, seconds],
  ["2026-01-01T00:00:00.123Z", "2025-12-31T23:59:59Z"],
  [seconds, "2026-01-01T00:00:00.789Z"],
]) for (const status of ["completed", "failed"] as const) test(`Job public rebuild normalizes ${status} ${startedAt} / ${endedAt} without source changes`, async t => {
  const f = await fixture(t), runId = "r00000001", folder = join(f.directory, "jobs", "example");
  const rows = [
    { runId, sequence: 1, at: startedAt, type: "job.start", jobId: "example" },
    { runId, sequence: 2, at: milliseconds, type: "job.log", level: "info", event: "Synthetic signed zero", payload: { amount: -0 } },
    { runId, sequence: 3, at: endedAt, type: "job.end", status, ...(status === "failed" ? { errorCode: "JOB_FAILED", errorMessage: "The job failed." } : {}) },
  ];
  assert.ok(rows.every(checkRunRecord));
  const bytes = Buffer.from(rows.map(row => ` \t${stringifyJson(row)}\r\n`).join(""));
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, `${runId}.jsonl`); await writeFile(path, bytes, { mode: 0o600 });
  await f.runner.rebuildJobResults();
  const result = await f.runner.getRunResult(runId); assert.ok(checkJobRunResult(result));
  assert.equal(result.startedAt, new Date(startedAt).toISOString()); assert.equal(result.endedAt, new Date(endedAt).toISOString());
  assert.equal(Date.parse(result.startedAt), Date.parse(startedAt)); assert.equal(Date.parse(result.endedAt), Date.parse(endedAt));
  assert.equal(result.runId, runId); assert.equal(result.status, status);
  assert.deepEqual(await f.runner.listRunResults(), [result]);
  const [summary] = await f.runner.listJobs(); assert.ok(checkJobSummary(summary)); assert.equal(summary.updatedAt, result.endedAt);
  assert.deepEqual(summary.latestResult, result); assert.equal(summary.runCount, 1);
  assert.deepEqual(await readFile(path), bytes);
  const resultPath = join(f.directory, "results", "jobs", "example.jsonl"), before = await readFile(resultPath);
  await f.runner.rebuildJobResults(); assert.deepEqual(await readFile(resultPath), before); assert.deepEqual(await readFile(path), bytes);
});

test("Job normal append and rebuild use identical canonical start/end with seconds from the writer", async t => {
  const f = await fixture(t); t.mock.method(clock, "now", () => seconds);
  const result = await f.runner.run(job(async () => {})); assert.ok(checkJobRunResult(result));
  assert.equal(result.startedAt, milliseconds); assert.equal(result.endedAt, milliseconds);
  const path = join(f.directory, "jobs", "example", `${result.runId}.jsonl`), bytes = await readFile(path);
  assert.ok(bytes.toString().trim().split("\n").map(line => JSON.parse(line)).every(row => row.at === seconds && checkRunRecord(row)));
  assert.deepEqual(await f.runner.getRunResult(result.runId), result);
  await f.runner.rebuildJobResults(); assert.deepEqual(await f.runner.getRunResult(result.runId), result);
  assert.deepEqual(await readFile(path), bytes);
});
