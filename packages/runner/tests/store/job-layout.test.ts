import { jobResult, jobResults } from "../job/assertions.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fixture, job } from "../fixtures.ts";

test("the record directory layout holds jobs, results and locks only", async t => {
  const f = await fixture(t);
  jobResult(await f.runner.run(job(async () => {})));
  assert.deepEqual((await readdir(f.directory)).sort(), ["jobs", "locks", "results"]);
});

for (const kind of ["directory", "file", "symlink"] as const) {
  test(`a root entry named runs is ignored like any unknown root entry (${kind})`, async t => {
    const f = await fixture(t);
    await mkdir(f.directory, { recursive: true, mode: 0o700 });
    const unknown = join(f.directory, "runs");
    if (kind === "directory") { await mkdir(unknown, { mode: 0o700 }); await writeFile(join(unknown, "note.txt"), "fixture", { mode: 0o600 }); }
    else if (kind === "file") await writeFile(unknown, "fixture", { mode: 0o600 });
    else await symlink(join(f.parent, "missing-target"), unknown);
    assert.deepEqual(await f.runner.listJobs(), []);
    const run = jobResult(await f.runner.run(job(async () => {})));
    assert.deepEqual(jobResults(await f.runner.listRunResults()), [run]);
    assert.deepEqual(await f.runner.getRunResult(run.runId), run);
    await f.runner.rebuildJobResults();
    assert.deepEqual(jobResults(await f.runner.listRunResults()), [run]);
    assert.deepEqual((await readdir(f.directory)).sort(), ["jobs", "locks", "results", "runs"]);
  });
}

test("job history ignores independent conversation records in the shared root", async t => {
  const f = await fixture(t), conversations = join(f.directory, "conversations");
  await mkdir(conversations, { recursive: true, mode: 0o700 });
  await writeFile(join(conversations, "example.jsonl"), "not a Job run\n", { mode: 0o600 });
  assert.deepEqual(await f.runner.listJobs(), []);
  const run = jobResult(await f.runner.run(job(async () => {})));
  assert.deepEqual(jobResults(await f.runner.listRunResults()), [run]);
  await f.runner.rebuildJobResults();
  assert.equal(await readFile(join(conversations, "example.jsonl"), "utf8"), "not a Job run\n");
});
