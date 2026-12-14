import { observedLevels } from "../logger.ts";
import { readSavedPrefix } from "./assertions.ts";

import { jobResult, jobResults } from "./assertions.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { code, fixture, rawRecords, saveRun } from "../fixtures.ts";

async function history(directory: string, runId: string, ordinary: boolean, at: string, status: "completed" | "failed" | "running" = "completed", name = "example") {
  const raw = rawRecords(runId, name, at);
  raw.push(ordinary
    ? { type: "job.log", level: "info", event: "ordinary", payload: { value: "PRIVATE_PAYLOAD", noop: false, attention: true } }
    : { type: "job.log", level: "warning", event: "business issue", payload: { value: "PRIVATE_PAYLOAD", business: "PRIVATE_RESULT" } });
  if (status === "completed") raw.push({ type: "job.end", status });
  if (status === "failed") raw.push({ type: "job.end", status, errorCode: "JOB_FAILED", errorMessage: "failed" });
  return saveRun(directory, runId, raw.result, name);
}

test("run lists return all matching summaries in stable order regardless of status, attention or writes", async t => {
  const f = await fixture(t), at = "2026-01-01T00:00:00.000Z";
  for (const runId of ["a", "b", "c"]) await history(f.directory, runId, false, at);
  await history(f.directory, "hidden", true, "2026-01-02T00:00:00.000Z");
  await history(f.directory, "failed", true, "2026-01-03T00:00:00.000Z", "failed");
  await history(f.directory, "running", true, "2026-01-04T00:00:00.000Z", "running");
  await history(f.directory, "elsewhere", false, at, "completed", "other");
  assert.deepEqual((await f.runner.listJobs()).map(job => [job.jobId, job.runCount]), [["example", 0], ["other", 0]]);
  await f.runner.rebuildJobResults();
  const all = jobResults(await f.runner.listRunResults({ jobId: "example" }));
  assert.deepEqual(all.map(run => run.runId), ["failed", "hidden", "c", "b", "a"]);
  const summary = (jobResult(await f.runner.getRunResult("hidden")))!;
  assert.equal(((await observedLevels(f.runner, (summary).runId)).warning > 0), false);
  assert.equal(Object.hasOwn(summary, "noop"), false);
  assert.deepEqual(summary, all.find(run => run.runId === "hidden"));
  assert.ok(all.every(run => !("entries" in run) && !("result" in run)));
  assert.doesNotMatch(JSON.stringify([summary, all]), /PRIVATE_PAYLOAD|PRIVATE_RESULT/);
  const entries = JSON.stringify(await readSavedPrefix(f.runner, f.directory, "hidden"));
  assert.match(entries, /PRIVATE_PAYLOAD/); assert.doesNotMatch(entries, /PRIVATE_RESULT/);
});

test("job overview aggregates every run, including ordinary read-only jobs, without detail payloads", async t => {
  const f = await fixture(t), at = "2026-01-01T00:00:00.000Z";
  await history(f.directory, "b", true, at, "completed", "only-noop");
  await history(f.directory, "a", false, at, "completed", "active");
  await history(f.directory, "c", false, at, "failed", "active");
  await history(f.directory, "d", true, at, "running", "active");
  await f.runner.rebuildJobResults();
  const jobs = await f.runner.listJobs();
  assert.deepEqual(jobs.map(job => job.jobId), ["active", "only-noop"]);
  assert.equal(jobs[0].runCount, 2); assert.equal(jobs[0].latestResult!.runId, "c");
  assert.equal(jobs[0].latestResult!.status, "failed");
  assert.equal(jobs[1].runCount, 1); assert.equal(((await observedLevels(f.runner, (jobs[1].latestResult!).runId)).warning > 0), false);
  assert.deepEqual(await f.runner.listJobs({ jobId: "active" }), [jobs[0]]);
  assert.deepEqual(await f.runner.listJobs({ jobId: "absent" }), []);
  assert.doesNotMatch(JSON.stringify(jobs), /PRIVATE_PAYLOAD|PRIVATE_RESULT|entries/);
  jobs[0].latestResult!.summary.llm.tokenUsage.requests = 99; jobs[0].latestResult!.summary.llm.webSearchUsage.searchCalls = 99; jobs[0].latestResult!.endedAt = "changed";
  const fresh = await f.runner.listJobs();
  assert.equal(fresh[0].latestResult!.summary.llm.tokenUsage.requests, 0); assert.equal(fresh[0].latestResult!.summary.llm.webSearchUsage.searchCalls, 0); assert.equal(fresh[0].latestResult!.endedAt, at);
});

test("job and run time ranges use startedAt [from,to), normalize UTC seconds and reject invalid dates", async t => {
  const f = await fixture(t);
  for (const day of [1, 2, 3]) await history(f.directory, `day-${day}`, false, `2026-01-0${day}T00:00:00.000Z`);
  await f.runner.rebuildJobResults();
  const range = { from: "2026-01-02T00:00:00Z", to: "2026-01-03T00:00:00Z" };
  assert.deepEqual((jobResults(await f.runner.listRunResults(range))).map(run => run.runId), ["day-2"]);
  const jobs = await f.runner.listJobs(range);
  assert.equal(jobs.length, 1); assert.equal(jobs[0].runCount, 1); assert.equal(jobs[0].latestResult!.runId, "day-2");
  for (const from of ["2026-02-30T00:00:00Z", "2026-01-01", "2026-01-01T00:00:00-08:00", "bad"]) {
    await assert.rejects(f.runner.listRunResults({ from }), code("INVALID_ARGUMENT"));
    await assert.rejects(f.runner.listJobs({ from }), code("INVALID_ARGUMENT"));
  }
  await assert.rejects(f.runner.listJobs({ from: range.to, to: range.from }), code("INVALID_ARGUMENT"));
  for (const options of [{ limit: 1 }, { cursor: "old" }, { afterSequence: 1 }, { includeNoop: true }, { includeNoop: false }]) {
    await assert.rejects(f.runner.listRunResults(options as never), code("INVALID_ARGUMENT"));
    await assert.rejects(f.runner.listJobs(options as never), code("INVALID_ARGUMENT"));
  }
});

test("single-run methods return null for missing runs and return independent summaries and raw entries", async t => {
  const f = await fixture(t), raw = rawRecords("empty");
  await saveRun(f.directory, "empty", raw.result);
  assert.equal(jobResult(await f.runner.getRunResult("absent")), null);
  await assert.rejects(readSavedPrefix(f.runner, f.directory, "absent"), code("NOT_FOUND"));
  assert.deepEqual(await readSavedPrefix(f.runner, f.directory, "empty"), raw.result);
  await f.runner.rebuildJobResults();
  assert.equal(jobResult(await f.runner.getRunResult("empty")), null);
  await history(f.directory, "done", true, "2026-01-01T00:00:00.000Z");
  await f.runner.rebuildJobResults();
  const summary = (jobResult(await f.runner.getRunResult("done")))!;
  assert.deepEqual(Object.keys(summary).sort(), ["endedAt", "jobId", "logCounts", "runId", "startedAt", "status", "summary", "type"]);
  summary.summary.llm.tokenUsage.requests = 99; summary.summary.llm.webSearchUsage.searchCalls = 99; summary.startedAt = "2025-01-01T00:00:00.000Z";
  summary.logCounts.info = 99;
  const entries = (await readSavedPrefix(f.runner, f.directory, "done"))!;
  const log = entries[1];
  assert.ok((log.type === "job.log" && log.level === "info"));
  log.event = "changed local copy";
  assert.equal((jobResult(await f.runner.getRunResult("done")))?.summary.llm.tokenUsage.requests, 0);
  assert.equal((jobResult(await f.runner.getRunResult("done")))?.summary.llm.webSearchUsage.searchCalls, 0);
  assert.deepEqual((jobResult(await f.runner.getRunResult("done")))!.logCounts, { info: 1, warning: 0, error: 0 });
  assert.equal((jobResult(await f.runner.getRunResult("done")))!.startedAt, "2026-01-01T00:00:00.000Z");
  const reread = (await readSavedPrefix(f.runner, f.directory, "done"))![1];
  assert.ok((reread.type === "job.log" && reread.level === "info"));
  assert.equal(reread.event, "ordinary");
});

for (const scenario of ["sequence", "id", "job-name", "duplicate-start", "duplicate-end", "unknown-type", "extra-field",
  "end-with-result", "invalid-status", "finished-with-failure", "failed-with-result", "missing-failure", "invalid-failure",
  "invalid-failure-code", "empty-failure-message", "extra-failure-field", "legacy-result-entry", "legacy-report-entry",
  "old-type-log-source", "schema-version-1", "schema-version-2", "old-bare-start", "old-bare-end", "blank", "malformed", "utf8", "empty-file"]) {
  test(`records and rebuild reject corrupt or obsolete raw records: ${scenario}`, async t => {
    const f = await fixture(t), raw = rawRecords("bad");
    raw.push({ type: "job.log", level: "info", event: "test" });
    raw.push({ type: "job.end", status: "completed" });
    const end = raw.result[2];
    if (scenario === "sequence") raw.result[1].sequence = 99;
    if (scenario === "id") raw.result[1].runId = "other";
    if (scenario === "job-name") raw.result[0].jobId = "other";
    if (scenario === "duplicate-start") raw.result[1] = { ...raw.result[0], sequence: 2 };
    if (scenario === "duplicate-end") raw.push({ type: "job.end", status: "completed" });
    if (scenario === "unknown-type") raw.result[1].type = "unknown";
    if (scenario === "extra-field") raw.result[1].surprise = true;
    if (scenario === "end-with-result") end.result = { noop: false };
    if (scenario === "invalid-status") end.status = "unknown";
    if (scenario === "finished-with-failure") { end.errorCode = "JOB_FAILED"; end.errorMessage = "failed"; }
    if ((scenario.includes("failure") && scenario !== "finished-with-failure") || scenario === "failed-with-result") {
      end.status = "failed"; end.errorCode = "JOB_FAILED"; end.errorMessage = "failed";
    }
    if (scenario === "failed-with-result") end.result = { noop: false };
    if (scenario === "missing-failure") delete end.errorCode;
    if (scenario === "invalid-failure") end.errorMessage = null;
    if (scenario === "invalid-failure-code") end.errorCode = "UNKNOWN";
    if (scenario === "empty-failure-message") end.errorMessage = "";
    if (scenario === "extra-failure-field") end.failure = { code: "JOB_FAILED", message: "failed", secret: "PRIVATE" };
    if (scenario === "old-type-log-source") raw.result[1] = { ...raw.result[1], type: "log", source: "job", message: "old" };
    if (scenario === "legacy-result-entry" || scenario === "legacy-report-entry") {
      raw.result[1] = { ...raw.result[1], type: scenario === "legacy-result-entry" ? "result" : "report", value: { noop: false } };
      delete raw.result[1].message;
    }
    if (scenario === "schema-version-1" || scenario === "schema-version-2") raw.result[0].schemaVersion = scenario.endsWith("1") ? 1 : 2;
    if (scenario === "old-bare-start") raw.result[0].type = "start";
    if (scenario === "old-bare-end") end.type = "end";
    const path = await saveRun(f.directory, "bad", raw.result);
    if (scenario === "blank") await writeFile(path, "\n");
    if (scenario === "malformed") await writeFile(path, "{bad json}\n");
    if (scenario === "utf8") await writeFile(path, Buffer.from([0xff, 10]));
    if (scenario === "empty-file") await writeFile(path, "");
    await assert.rejects(f.runner.rebuildJobResults(), code("INVALID_DATA"));
    assert.equal(await f.runner.getRunResult("bad"), null);
    await assert.rejects(readSavedPrefix(f.runner, f.directory, "bad"), code("INVALID_DATA"));
    assert.deepEqual(await f.runner.listRunResults(), []);
    assert.equal((await f.runner.listJobs())[0].runCount, 0);
  });
}

test("published queries ignore raw payload edits; rebuild still validates source records", async t => {
  const f = await fixture(t);
  const raw = rawRecords("old", "example", "2020-01-01T00:00:00.000Z");
  const path = await saveRun(f.directory, "old", raw.result);
  await history(f.directory, "current", false, "2026-01-01T00:00:00.000Z");
  await f.runner.rebuildJobResults();
  await writeFile(path, (await readFile(path, "utf8")) + "corrupt\n");
  assert.equal((jobResults(await f.runner.listRunResults({ from: "2025-01-01T00:00:00Z" }))).length, 1);
  assert.equal((await f.runner.listJobs({ from: "2025-01-01T00:00:00Z" }))[0].runCount, 1);
  assert.deepEqual(await f.runner.listJobs({ jobId: "other" }), []);
  assert.ok((await readFile(path, "utf8")).includes("corrupt"));
  assert.equal((await f.runner.listJobs({ jobId: "example" }))[0].runCount, 1);
  await assert.rejects(f.runner.rebuildJobResults(), code("INVALID_DATA"));
});
