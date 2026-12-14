import type { FixtureRunSummary } from "../fixtures.ts";
import { observedLevels } from "../logger.ts";
import { readSavedPrefix } from "./assertions.ts";

import { jobResult, jobResults } from "./assertions.ts";
import assert from "node:assert/strict";
import { access, appendFile, mkdir, readFile, readdir, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createJobRunner } from "../../index.ts";
import type { JobRunResult as RunResult } from "../../index.ts";
import { io } from "../../store/files.ts";
import { appendJobResult } from "../../job/result-files.ts";
import { audits, code, fixture, job, llmAudit, rawRecords, saveRun, isRawJobPath } from "../fixtures.ts";

const indexPath = (directory: string, name = "example") => join(directory, "results", "jobs", `${name}.jsonl`);
async function summaries(directory: string, name = "example"): Promise<RunResult<FixtureRunSummary>[]> {
  return (await readFile(indexPath(directory, name), "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
}

test("completed runs append bare summaries including read-only executions and failures, exactly once per ID", async t => {
  const f = await fixture(t);
  const first = jobResult(await f.runner.run(job(async (_services, log) => { await log.info("PRIVATE_EVIDENCE", { large: "x".repeat(5000) }); })));
  const prefix = await readFile(indexPath(f.directory), "utf8");
  const second = jobResult(await f.runner.run(job(async () => { throw new Error("PRIVATE_FAILURE"); })));
  assert.deepEqual(jobResults(await summaries(f.directory)), [first, second]);
  assert.ok((await readFile(indexPath(f.directory), "utf8")).startsWith(prefix));
  assert.doesNotMatch(prefix, /PRIVATE_EVIDENCE|large|entries|schemaVersion/);
  assert.equal(Object.hasOwn(first, "noop"), false); assert.equal(second.status, "failed");
  assert.equal((await stat(join(f.directory, "results", "jobs"))).mode & 0o777, 0o700);
  assert.equal((await stat(indexPath(f.directory))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(join(f.directory, "jobs", "example")), [first.runId, second.runId].sort().map(runId => `${runId}.jsonl`));
  await assert.rejects(appendJobResult(await realpath(f.directory), first), code("IO_FAILED"));
  assert.deepEqual(jobResults(await summaries(f.directory)), [first, second]);
});

test("fresh handles reuse summary files without opening raw logs; raw details still read and preserve values", async t => {
  const f = await fixture(t);
  const first = jobResult(await f.runner.run(job(async (_services, log) => { await log.info("ordinary"); })));
  const second = jobResult(await f.runner.run(job(async (_services, log) => { await log.warning("review"); })));
  const open = io.open, reads: string[] = [];
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => { reads.push(String(args[0])); return open(...args); });
  const runner = createJobRunner(f.options);
  const jobs = await runner.listJobs();
  assert.equal(jobs[0].runCount, 2);
  assert.deepEqual((jobResults(await runner.listRunResults())).map(run => run.runId), [second.runId, first.runId]);
  assert.deepEqual(jobResult(await runner.getRunResult(first.runId)), first);
  jobs[0].latestResult!.summary.llm.tokenUsage.requests = 999; jobs[0].latestResult!.endedAt = "changed";
  const changed = (jobResult(await runner.getRunResult(second.runId)))!;
  changed.summary.llm.tokenUsage.requests = 999; changed.endedAt = "2025-01-01T00:00:00.000Z";
  assert.deepEqual(jobResult(await runner.getRunResult(second.runId)), second);
  assert.equal(reads.filter(path => isRawJobPath(path)).length, 0);
  const entries = (await readSavedPrefix(runner, f.directory, second.runId))!;
  assert.equal(entries[1].type, "job.log");
  assert.equal(reads.filter(path => isRawJobPath(path)).length, 1);
});

test("rebuild indexes all terminal history, keeps usage/order/ranges, and leaves unfinished runs live", async t => {
  const f = await fixture(t);
  const usage = { inputTokens: 20, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 0, reasoningTokens: 3 };
  for (const [runId, name, day, state] of [["old", "example", 1, "finished"], ["failed", "example", 2, "failed"], ["live", "example", 3, "running"], ["other", "other", 4, "finished"]] as const) {
    const raw = rawRecords(runId, name, `2026-01-0${day}T00:00:00.000Z`), pair = audits("same-call-id", usage, "search", { searchCalls: 2, complete: true });
    raw.push(llmAudit(pair.before, "request")); raw.push(llmAudit(pair.after, "response"));
    if (state === "finished") raw.push({ type: "job.end", status: "completed" });
    if (state === "failed") raw.push({ type: "job.end", status: "failed", errorCode: "JOB_FAILED", errorMessage: "failed" });
    await saveRun(f.directory, runId, raw.result, name);
  }
  assert.deepEqual(await f.runner.listRunResults(), []);
  await assert.rejects(access(join(f.directory, "results", "jobs")), { code: "ENOENT" });
  await f.runner.rebuildJobResults();
  const expected = jobResults(await f.runner.listRunResults()), jobs = await f.runner.listJobs();
  assert.deepEqual((jobResults(await summaries(f.directory))).map(row => row.runId).sort(), ["failed", "old"]);
  assert.deepEqual(await f.runner.listJobs(), jobs);
  assert.deepEqual(jobResults(await f.runner.listRunResults()), expected);
  assert.deepEqual((jobResults(await f.runner.listRunResults())).map(row => row.runId), ["other", "failed", "old"]);
  const filtered = await f.runner.listJobs({ jobId: "example", from: "2026-01-02T00:00:00Z", to: "2026-01-03T00:00:00Z" });
  assert.equal(filtered[0].runCount, 1); assert.equal(filtered[0].latestResult!.summary.llm.tokenUsage.requests, 1);
  assert.equal(filtered[0].latestResult!.summary.llm.webSearchUsage.searchCalls, 2);
  const path = join(f.directory, "jobs", "example", "live.jsonl");
  await appendFile(path, JSON.stringify({ type: "job.end", runId: "live", sequence: 4, at: "2026-01-03T00:01:00.000Z", status: "completed" }) + "\n");
  assert.equal(jobResult(await f.runner.getRunResult("live")), null);
  assert.equal((jobResults(await summaries(f.directory))).length, 2); // Queries never scan unpublished terminal facts.
  await f.runner.rebuildJobResults({ jobId: "example" });
  assert.equal((jobResults(await summaries(f.directory))).length, 3);
  const before = await readFile(indexPath(f.directory));
  await f.runner.rebuildJobResults({ jobId: "example" });
  assert.deepEqual(await readFile(indexPath(f.directory)), before);
});

test("queries retain only published results while records expose the in-flight run", async t => {
  const f = await fixture(t), old = jobResult(await f.runner.run(job(async () => {})));
  let live = "";
  const result = jobResult(await f.runner.run(job(async (_services, log) => {
    const all = jobResults(await f.runner.listRunResults());
    live = (await readdir(join(f.directory, "jobs", "example"))).find(file => file !== `${old.runId}.jsonl`)!.slice(0, -6);
    assert.equal(all.length, 1);
    assert.deepEqual(jobResults(await summaries(f.directory)), [old]);
    await log.warning("attention during execution", {});
    assert.equal(jobResult(await f.runner.getRunResult(live)), null);
    assert.equal((await f.runner.listJobs())[0].runCount, 1);
    await assert.rejects(f.runner.rebuildJobResults(), code("RUN_BUSY"));
  })));
  assert.equal(result.runId, live);
  assert.deepEqual(jobResults(await summaries(f.directory)), [old, result]);
});

test("truncated result tail refuses queries and execution until explicit rebuild", async t => {
  const f = await fixture(t), first = jobResult(await f.runner.run(job(async () => {})));
  const second = jobResult(await f.runner.run(job(async () => {})));
  const path = indexPath(f.directory), firstLine = JSON.stringify(first) + "\n";
  await writeFile(path, firstLine + JSON.stringify(second).slice(0, -4));
  const before = await readFile(path);
  await assert.rejects(f.runner.getRunResult(second.runId), code("INVALID_DATA"));
  await assert.rejects(f.runner.listJobs(), code("INVALID_DATA"));
  assert.deepEqual(await readFile(path), before);
  await assert.rejects(f.runner.run(job(async () => { assert.fail("corrupt collection must block start"); })), code("INVALID_DATA", false));
  await f.runner.rebuildJobResults();
  const third = jobResult(await f.runner.run(job(async () => {})));
  assert.equal((await f.runner.listJobs())[0].runCount, 3);
  await f.runner.rebuildJobResults();
  assert.deepEqual((jobResults(await summaries(f.directory))).map(row => row.runId).sort(), [first.runId, second.runId, third.runId].sort());
});

test("identical and conflicting duplicate results both reject until explicit rebuild", async t => {
  const f = await fixture(t), run = jobResult(await f.runner.run(job(async () => {}))), path = indexPath(f.directory);
  await appendFile(path, JSON.stringify(run) + "\n");
  await assert.rejects(f.runner.listJobs(), code("INVALID_DATA"));
  await assert.rejects(appendJobResult(await realpath(f.directory), run), code("IO_FAILED"));
  await f.runner.rebuildJobResults();
  assert.deepEqual(jobResults(await summaries(f.directory)), [run]);
  await appendFile(path, JSON.stringify({ ...run, attention: !((await observedLevels(f.runner, (run).runId)).warning > 0) }) + "\n");
  await assert.rejects(f.runner.getRunResult(run.runId), code("INVALID_DATA"));
  await f.runner.rebuildJobResults();
  assert.deepEqual(jobResults(await summaries(f.directory)), [run]);
});

test("deleted raw runs retain their published results until rebuild removes them", async t => {
  const f = await fixture(t), run = jobResult(await f.runner.run(job(async () => {})));
  await unlink(join(f.directory, "jobs", "example", `${run.runId}.jsonl`));
  assert.equal((await f.runner.listJobs())[0].runCount, 1);
  assert.deepEqual(jobResults(await f.runner.listRunResults()), [run]);
  assert.deepEqual(jobResult(await f.runner.getRunResult(run.runId)), run);
  await assert.rejects(readSavedPrefix(f.runner, f.directory, run.runId), code("NOT_FOUND"));
  await f.runner.rebuildJobResults();
  assert.deepEqual(jobResults(await summaries(f.directory)), []);
  assert.deepEqual(await f.runner.listRunResults(), []);
  assert.equal(await f.runner.getRunResult(run.runId), null);
  assert.equal((await f.runner.listJobs())[0].runCount, 0);
});

test("explicit rebuild refreshes externally edited terminal logs; raw corruption never passes rebuilding", async t => {
  const f = await fixture(t), run = jobResult(await f.runner.run(job(async () => {})));
  const raw = rawRecords(run.runId);
  raw.push({ type: "job.log", level: "warning", event: "external history repair" });
  raw.push({ type: "job.end", status: "completed" });
  const path = await saveRun(f.directory, run.runId, raw.result);
  assert.deepEqual(jobResult(await f.runner.getRunResult(run.runId)), run); // Result queries do not read edited raw files.
  await f.runner.rebuildJobResults();
  const rebuilt = jobResult(await f.runner.getRunResult(run.runId)); assert.ok(rebuilt);
  assert.equal(rebuilt.startedAt, "2026-01-01T00:00:00.000Z"); assert.equal(Object.hasOwn(rebuilt, "attention"), false);
  assert.equal((await observedLevels(f.runner, run.runId)).warning, 1);
  const indexBefore = await readFile(indexPath(f.directory));
  await appendFile(path, "broken\n");
  await assert.rejects(readSavedPrefix(f.runner, f.directory, run.runId), code("INVALID_DATA"));
  await assert.rejects(f.runner.rebuildJobResults(), code("INVALID_DATA"));
  assert.deepEqual(await readFile(indexPath(f.directory)), indexBefore);
});

test("maintenance validates arguments before IO, is lazy on a missing root, and targets whole jobs", async t => {
  const f = await fixture(t);
  await f.runner.rebuildJobResults();
  await assert.rejects(access(f.directory), { code: "ENOENT" });
  for (const options of [{ jobId: "../outside" }, { jobId: "Example" }, { from: "2026-01-01T00:00:00Z" }, { includeNoop: true }, null]) {
    await assert.rejects(f.runner.rebuildJobResults(options as never), code("INVALID_ARGUMENT"));
  }
  let getters = 0;
  await assert.rejects(f.runner.rebuildJobResults({ get jobId() { getters++; return "example"; } }), code("INVALID_ARGUMENT"));
  assert.equal(getters, 0);
  await assert.rejects(Reflect.apply(f.runner.rebuildJobResults, null, [{}, {}]), code("INVALID_ARGUMENT"));
  await mkdir(f.directory, { mode: 0o700 });
  await assert.rejects(f.runner.rebuildJobResults({ jobId: "absent" }), code("NOT_FOUND"));
  await assert.rejects(access(join(f.directory, "results")), { code: "ENOENT" });
  await mkdir(join(f.directory, "jobs", "absent"), { recursive: true, mode: 0o700 });
  await f.runner.rebuildJobResults({ jobId: "absent" });
  assert.deepEqual(jobResults(await summaries(f.directory, "absent")), []);
  const bad = rawRecords("bad", "other");
  await saveRun(f.directory, "bad", bad.result, "other", "broken\n");
  await f.runner.rebuildJobResults({ jobId: "absent" });
  await assert.rejects(f.runner.rebuildJobResults(), code("INVALID_DATA"));
});
