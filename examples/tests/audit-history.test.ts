import assert from "node:assert/strict";
import { chmod, cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJobRunner, rebuildJobResults } from "@lychee-tools/runner";
import { createCounterService } from "../basic/counter.ts";
import { createStockSink, createStockSource } from "../realistic/services.ts";

test("current reducers rebuild results from pre-declaration Counter and Stock records", async t => {
  const recordDirectory = await mkdtemp(join(tmpdir(), "lychee-audit-history-"));
  t.after(() => rm(recordDirectory, { recursive: true, force: true }));
  // Job JSONL captured from the unmodified examples at 4d4cb67 (#80), with stack paths shortened.
  const fixture = fileURLToPath(new URL("fixtures/legacy-job-audits/", import.meta.url));
  await cp(fixture, recordDirectory, { recursive: true });
  // Git checkouts do not preserve the private modes required by the record store.
  for (const entry of await readdir(recordDirectory, { recursive: true, withFileTypes: true })) {
    await chmod(join(entry.parentPath, entry.name), entry.isDirectory() ? 0o700 : 0o600);
  }
  // Supply only audit metadata and reducers, without executable client factories.
  const projection = <A, R>({ audits, summarizeAudit }: { audits: A; summarizeAudit: R }) => ({ audits, summarizeAudit });
  const counter = { counter: projection(createCounterService(0)) };
  const stock = { source: projection(createStockSource(new Map())), sink: projection(createStockSink()) };
  const history = createJobRunner({ recordDirectory, services: {} });

  for (const [services, jobId, count] of [[counter, "read-counter", 1], [stock, "sync-stock", 2]] as const) {
    const archived = await history.listRunResults({ jobId });
    assert.equal(archived.length, count);
    const jobDirectory = join(recordDirectory, "jobs", jobId);
    const rawRuns = async () => Promise.all((await readdir(jobDirectory)).sort().map(async name => ({
      name, bytes: await readFile(join(jobDirectory, name)),
    })));
    const originalRuns = await rawRuns();
    assert.equal(originalRuns.length, count);
    await rm(join(recordDirectory, "results", "jobs", `${jobId}.jsonl`));
    await rebuildJobResults({ recordDirectory, services }, { jobId });
    assert.deepEqual(await history.listRunResults({ jobId }), archived);
    assert.deepEqual(await rawRuns(), originalRuns);
  }
});
