import { jobResult, jobResults, liveRun, readSavedPrefix } from "./assertions.ts";
import assert from "node:assert/strict";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createJobRunner } from "../../index.ts";
import { code, fixture, job, rawRecords, saveRun } from "../fixtures.ts";

const warnings = async (f: Awaited<ReturnType<typeof fixture>>, runId: string) =>
  (await readSavedPrefix(f.runner, f.directory, runId)).filter(row => (row.type === "job.log" && row.level === "warning")).length;
test("business methods select levels; warnings and errors do not change real execution outcome or results", async t => {
  const f = await fixture(t);
  const first = jobResult(await f.runner.run(job(async (_services, log) => {
    const live = await liveRun(f.directory);
    assert.equal(await f.runner.getRunResult(live.runId), null);
    assert.equal(await warnings(f, live.runId), 0);
    await log.warning("review this");
    await log.error("a handled step error", { type: "job.end", status: "failed" });
    await log.info("runner.log", { type: "llm.response", nested: { type: "keep me" }, attention: true });
    assert.equal(await warnings(f, live.runId), 1);
    assert.equal(await f.runner.getRunResult(live.runId), null);
  })));
  assert.equal(first.status, "completed"); assert.equal(Object.hasOwn(first, "attention"), false);
  const second = jobResult(await f.runner.run(job(async (_services, log) => { await log.info("ordinary", { attention: true }); })));
  assert.equal(second.status, "completed"); assert.equal(await warnings(f, second.runId), 0);
  const failed = jobResult(await f.runner.run(job(async () => { throw new Error("synthetic failure without business error"); })));
  assert.equal(failed.status, "failed"); assert.equal(Object.hasOwn(failed, "attention"), false);
  const reader = createJobRunner(f.options), expected = jobResults(await reader.listRunResults());
  await reader.rebuildJobResults();
  assert.deepEqual(jobResults(await reader.listRunResults()), expected);
  assert.deepEqual(await reader.getRunResult(first.runId), first);
});

test("partial warning is not evidence before its newline; ordinary payload fields stay opaque", async t => {
  const f = await fixture(t), raw = rawRecords("partial");
  raw.push({ type: "job.log", level: "warning", event: "review", payload: { type: "job.end", attention: true } });
  const tail = JSON.stringify(raw.result.pop());
  const path = await saveRun(f.directory, "partial", raw.result, "example", tail);
  await f.runner.rebuildJobResults(); assert.equal(await warnings(f, "partial"), 0);
  await appendFile(path, "\n"); assert.equal(await warnings(f, "partial"), 1);
  assert.equal(await f.runner.getRunResult("partial"), null);
  const rows = await readSavedPrefix(f.runner, f.directory, "partial");
  assert.equal(rows.length, 2);
  assert.ok(rows[1].type === "job.log"); assert.deepEqual(rows[1].payload, { type: "job.end", attention: true });
});

for (const attention of [false, true, null, "true", 1]) test(`removed result metadata is rejected rather than ignored: ${attention}`, async t => {
  const f = await fixture(t), run = jobResult(await f.runner.run(job(async (_services, log) => { await log.warning("review"); })));
  const index = join(f.directory, "results", "jobs", "example.jsonl"), path = join(f.directory, "jobs", "example", `${run.runId}.jsonl`), before = await readFile(path);
  const bytes = JSON.stringify({ ...run, attention }) + "\n"; await writeFile(index, bytes);
  await assert.rejects(f.runner.getRunResult(run.runId), code("INVALID_DATA"));
  await assert.rejects(f.runner.listRunResults(), code("INVALID_DATA"));
  await assert.rejects(f.runner.run(job(async () => assert.fail("must not run"))), code("INVALID_DATA", false));
  assert.equal(await readFile(index, "utf8"), bytes);
  await f.runner.rebuildJobResults(); assert.deepEqual(JSON.parse((await readFile(index, "utf8")).trim()), run);
  assert.deepEqual(await readFile(path), before);
});
