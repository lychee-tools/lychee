/** rebuildJobResults({ jobId }) names a known Job: a jobs/<jobId>/ directory or a published result file. */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { rebuildJobResults } from "../../index.ts";
import { jobResult } from "./assertions.ts";
import { code, fixture, job } from "../fixtures.ts";

const resultFolder = (directory: string) => join(directory, "results", "jobs");
async function listing(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) found.push(join(entry.parentPath, entry.name));
  return found.sort();
}

test("an unknown jobId is NOT_FOUND and publishes nothing, through the runner and the standalone entry", async t => {
  const f = await fixture(t);
  jobResult(await f.runner.run(job(async () => {})));
  const before = await listing(f.directory), bytes = await readFile(join(resultFolder(f.directory), "example.jsonl"));
  await assert.rejects(f.runner.rebuildJobResults({ jobId: "missing" }), code("NOT_FOUND"));
  await assert.rejects(rebuildJobResults({ recordDirectory: f.directory, services: {} }, { jobId: "missing" }), code("NOT_FOUND"));
  assert.deepEqual(await listing(f.directory), before);
  assert.deepEqual(await readFile(join(resultFolder(f.directory), "example.jsonl")), bytes);
});

test("an unknown jobId in a record directory without a root is NOT_FOUND; the full rebuild still returns", async t => {
  const f = await fixture(t);
  await assert.rejects(f.runner.rebuildJobResults({ jobId: "missing" }), code("NOT_FOUND"));
  await f.runner.rebuildJobResults();
  await assert.rejects(readdir(f.directory), { code: "ENOENT" });
});

test("an empty jobs/<jobId>/ directory is a known Job and publishes an empty collection", async t => {
  const f = await fixture(t);
  await mkdir(join(f.directory, "jobs", "quiet"), { recursive: true, mode: 0o700 });
  await f.runner.rebuildJobResults({ jobId: "quiet" });
  assert.equal(await readFile(join(resultFolder(f.directory), "quiet.jsonl"), "utf8"), "");
  assert.deepEqual(await f.runner.listJobs({ jobId: "quiet" }), [{ jobId: "quiet", runCount: 0, latestResult: null, updatedAt: null }]);
});

test("a full rebuild covers every known Job: an empty jobs/<jobId>/ directory gets an empty collection and can then run", async t => {
  const f = await fixture(t);
  await mkdir(join(f.directory, "jobs", "quiet"), { recursive: true, mode: 0o700 });
  await f.runner.rebuildJobResults();
  assert.equal(await readFile(join(resultFolder(f.directory), "quiet.jsonl"), "utf8"), "");
  const run = jobResult(await f.runner.run(job(async () => {}, "quiet")));
  assert.equal(run.jobId, "quiet");
  assert.equal((await f.runner.listRunResults({ jobId: "quiet" })).length, 1);
});

test("a published result without raw files is a known Job and is rebuilt to an empty collection", async t => {
  const f = await fixture(t);
  const run = jobResult(await f.runner.run(job(async () => {})));
  await writeFile(join(resultFolder(f.directory), "orphan.jsonl"), JSON.stringify({ ...run, jobId: "orphan", runId: "r0rphan01" }) + "\n", { mode: 0o600 });
  assert.equal((await f.runner.listRunResults({ jobId: "orphan" })).length, 1);
  await f.runner.rebuildJobResults({ jobId: "orphan" });
  assert.equal(await readFile(join(resultFolder(f.directory), "orphan.jsonl"), "utf8"), "");
  assert.equal((await f.runner.listRunResults({ jobId: "example" })).length, 1);
});
