import { observedLevels } from "../logger.ts";
import { liveRun, readSavedPrefix } from "./assertions.ts";

import { jobResult, jobResults } from "./assertions.ts";
import assert from "node:assert/strict";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { io } from "../../store/files.ts";
import { code, fixture } from "../fixtures.ts";

for (const replacement of ["incomplete", "contradictory"] as const) {
  test(`an acknowledged end that is ${replacement} at readback cannot masquerade as a successful run call`, async t => {
    const f = await fixture(t), sync = io.sync;
    let path: string | undefined, changed = false;
    t.mock.method(io, "sync", async (handle: Parameters<typeof io.sync>[0]) => {
      await sync(handle);
      if (!path || changed) return;
      const text = await readFile(path, "utf8"), rows = text.trimEnd().split("\n");
      const end = JSON.parse(rows.at(-1)!);
      if (end.type !== "job.end") return;
      changed = true;
      if (replacement === "incomplete") rows.pop();
      else rows[rows.length - 1] = JSON.stringify({ ...end, status: "failed", errorCode: "JOB_FAILED", errorMessage: "changed end" });
      await writeFile(path, rows.join("\n") + "\n");
    });
    await assert.rejects(f.runner.run({ jobId: "example", async execute() {
      const run = await liveRun(f.directory); path = join(f.directory, "jobs", "example", `${run.runId}.jsonl`);
    } }), code("INVALID_DATA", true));
    assert.equal(changed, true);
    const saved = await liveRun(f.directory);
    assert.equal(jobResult(await f.runner.getRunResult(saved.runId)), null);
    await f.runner.rebuildJobResults();
    assert.equal(jobResult(await f.runner.getRunResult(saved.runId))?.status ?? null, replacement === "incomplete" ? null : "failed");
    const next = jobResult(await f.runner.run({ jobId: "next", async execute() {} }));
    assert.equal(next.status, "completed"); assert.equal(((await observedLevels(f.runner, (next).runId)).warning > 0), false);
  });
}

test("caught pre-audit failures remain visible and retain the original client rejection", async t => {
  const f = await fixture(t);
  await unlink(f.ledgerFile);
  const run = jobResult(await f.runner.run({ jobId: "local-failures", async execute({ storage, llm }, log) {
    await assert.rejects(storage.read({}), { code: "ENOENT" });
    await assert.rejects(storage.applyChanges(null as never), TypeError);
    const response = await llm.generate(...([] as unknown as Parameters<typeof llm.generate>));
    assert.ok(response.status === "failed"); assert.equal(response.error.code, "INVALID_REQUEST");
    await log.info("Handled failures do not retract evidence", { attention: false, noop: true });
  } }));
  assert.equal(run.status, "completed"); assert.equal(((await observedLevels(f.runner, (run).runId)).warning > 0), false);
  const entries = (await readSavedPrefix(f.runner, f.directory, run.runId))!;
  assert.equal(entries.filter(entry => (entry.type === "runner.log" && entry.level === "error")).length, 2);
  assert.equal(run.summary.llm.tokenUsage.requests, 1); // The fixture owns local argument rejection and its response-only audit.
  assert.deepEqual(run, jobResult(await f.runner.getRunResult(run.runId)));
  assert.equal((jobResults(await f.runner.listRunResults())).length, 1);
});
