import { recordsJsonl } from "../record-view.ts";
import { readSavedPrefix } from "./assertions.ts";

import { jobResult, jobResults } from "./assertions.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createJobRunner } from "../../index.ts";
import { code, fixture, job } from "../fixtures.ts";

// Derived history is rebuilt as one current contract; original records and all remaining facts stay unchanged.
test("rebuilding removes retired summary fields and preserves every run, audit byte and explicit fact", async t => {
  const f = await fixture(t);
  const quiet = jobResult(await f.runner.run(job(async (_services, log) => { await log.info("ordinary payload", { noop: true }); })));
  const marked = jobResult(await f.runner.run(job(async (_services, log) => { await log.warning("review", undefined); })));
  const written = jobResult(await f.runner.run(job(async ({ storage }) => {
    await storage.read({});
    await storage.applyChanges({ changes: [{ type: "create_procurement" as const, procurement: { id: "p0001", title: "Synthetic", area: "fixture", item_ids: [], pending_items: [] } }] });
    throw new Error("synthetic failure after write");
  })));
  assert.equal(written.status, "failed"); assert.equal(written.summary.storage.writeStats.commits, 1);
  const current = jobResults(await f.runner.listRunResults());
  assert.equal(current.length, 3);
  const jobs = await f.runner.listJobs(), ledger = await readFile(f.ledgerFile);
  const originals = await Promise.all(current.map(run => readFile(join(f.directory, "jobs", run.jobId, `${run.runId}.jsonl`))));
  const index = join(f.directory, "results", "jobs", "example.jsonl");
  const obsolete = [quiet, marked, written].map(run => ({ ...run, noop: run.runId === quiet.runId }));
  const bytes = recordsJsonl(obsolete);
  await writeFile(index, bytes);
  const reader = createJobRunner(f.options);
  await assert.rejects(reader.listRunResults(), code("INVALID_DATA"));
  assert.equal(await readFile(index, "utf8"), bytes, "queries do not migrate on disk");
  await reader.rebuildJobResults();
  const rebuilt = (await readFile(index, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rebuilt.length, 3);
  for (const old of obsolete) {
    const { noop, ...expected } = old;
    assert.equal(typeof noop, "boolean");
    const summary = rebuilt.find(row => row.runId === old.runId);
    assert.equal(Object.hasOwn(summary, "noop"), false);
    assert.deepEqual(summary, expected);
  }
  assert.deepEqual(jobResults(await reader.listRunResults()), current);
  assert.deepEqual(await reader.listJobs(), jobs);
  for (const [i, run] of current.entries()) {
    assert.deepEqual(jobResult(await reader.getRunResult(run.runId)), run);
    assert.deepEqual(await readFile(join(f.directory, "jobs", run.jobId, `${run.runId}.jsonl`)), originals[i]);
  }
  assert.deepEqual(await readFile(f.ledgerFile), ledger);
  const entries = (await readSavedPrefix(reader, f.directory, quiet.runId))!;
  assert.deepEqual(entries[1].type === "job.log" && entries[1].payload, { noop: true });
});
