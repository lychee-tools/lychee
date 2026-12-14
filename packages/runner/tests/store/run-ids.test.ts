import { readSavedPrefix } from "../job/assertions.ts";

import { jobResult, jobResults } from "../job/assertions.ts";
import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { llmClient } from "../fixtures/services.ts";
import { runIdEntropy, RUN_ID_ALPHABET } from "../../store/ids.ts";
import { createJobRunner } from "../../index.ts";
import { code, fixture, job, rawRecords, saveRun } from "../fixtures.ts";

const generated = /^r(?=[0123456789abcdefghjkmnpqrstvwxyz]*[0-9])[0123456789abcdefghjkmnpqrstvwxyz]{8}$/;
function bytesFor(body: string): Uint8Array {
  assert.equal(body.length, 8);
  return Uint8Array.from([...body].map(character => {
    const index = RUN_ID_ALPHABET.indexOf(character);
    assert.notEqual(index, -1);
    return index;
  }));
}
async function bytes(path: string): Promise<Buffer> { return readFile(path); }

test("generated run IDs use the short r-prefixed Crockford format while old IDs remain queryable", async t => {
  const f = await fixture(t);
  const seen = new Set<string>();
  for (let i = 0; i < 8; i++) {
    const result = jobResult(await f.runner.run(job(async () => {}, `format-${i}`)));
    assert.match(result.runId, generated);
    assert.ok(/[0-9]/.test(result.runId.slice(1)));
    assert.equal(result.runId.length, 9);
    assert.equal(seen.has(result.runId), false);
    seen.add(result.runId);
  }

  for (const oldId of ["run-123e4567-e89b-12d3-a456-426614174000", "rabcdefgh"]) {
    const raw = rawRecords(oldId, "legacy");
    raw.push({ type: "job.end", status: "completed" });
    await saveRun(f.directory, oldId, raw.result, "legacy");
    await f.runner.rebuildJobResults();
    assert.equal((jobResult(await f.runner.getRunResult(oldId)))?.runId, oldId);
    assert.deepEqual(await readSavedPrefix(f.runner, f.directory, oldId), raw.result);
  }
});

test("allocation retries all-letter bodies and filename collisions across every job without rewriting history", async t => {
  const f = await fixture(t);
  const occupied: Array<{ runId: string; job: string; kind: "finished" | "failed" | "running" | "corrupt" | "partial" }> = [
    { runId: "r00000000", job: "example", kind: "finished" },
    { runId: "r00000001", job: "other", kind: "failed" },
    { runId: "r00000002", job: "unfinished", kind: "running" },
    { runId: "r00000003", job: "corrupt", kind: "corrupt" },
    { runId: "r00000004", job: "partial", kind: "partial" },
  ];
  for (const item of occupied) {
    if (item.kind === "corrupt") {
      const folder = join(f.directory, "jobs", item.job);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(join(folder, `${item.runId}.jsonl`), "{not json}\n", { mode: 0o600 });
      continue;
    }
    const raw = rawRecords(item.runId, item.job);
    if (item.kind === "finished") raw.push({ type: "job.end", status: "completed" });
    if (item.kind === "failed") raw.push({ type: "job.end", status: "failed", errorCode: "JOB_FAILED", errorMessage: "failed" });
    await saveRun(f.directory, item.runId, raw.result, item.job, item.kind === "partial" ? "{\"type\"" : "");
  }
  await f.runner.rebuildJobResults({ jobId: "example" });
  const before = new Map<string, Buffer>();
  for (const item of occupied) before.set(`${item.job}/${item.runId}`, await bytes(join(f.directory, "jobs", item.job, `${item.runId}.jsonl`)));

  const draws = ["abcdefgh", "00000000", "00000001", "00000002", "00000003", "00000004", "90000000"];
  let index = 0, calls = 0;
  t.mock.method(runIdEntropy, "bytes", () => { calls++; return bytesFor(draws[index++]!); });
  let executions = 0;
  const result = jobResult(await f.runner.run(job(async (_services, log) => { executions++; await log.warning("new run", undefined); })));

  assert.equal(result.runId, "r90000000");
  assert.equal(executions, 1);
  assert.equal(calls, draws.length);
  assert.equal((jobResult(await f.runner.getRunResult(result.runId)))?.status, "completed");
  for (const item of occupied) {
    assert.deepEqual(await bytes(join(f.directory, "jobs", item.job, `${item.runId}.jsonl`)), before.get(`${item.job}/${item.runId}`));
  }
});

test("allocation exhaustion happens under the jobs lock before publication, clients or job execution", async t => {
  const f = await fixture(t);
  let entropyCalls = 0, clientCreations = 0, jobCalls = 0;
  const entropy = t.mock.method(runIdEntropy, "bytes", () => { entropyCalls++; return bytesFor("abcdefgh"); });
  const create = llmClient.create;
  t.mock.method(llmClient, "create", (...args: Parameters<typeof llmClient.create>) => { clientCreations++; return Reflect.apply(create, llmClient, args); });

  await assert.rejects(f.runner.run(job(async () => { jobCalls++; })), error => {
    code("IO_FAILED", false)(error);
    assert.equal((error as { runId?: string }).runId, undefined);
    return true;
  });
  assert.ok(entropyCalls > 0 && entropyCalls < 200);
  assert.equal(clientCreations, 0);
  assert.equal(jobCalls, 0);
  assert.deepEqual(jobResults(await f.runner.listRunResults()), []);
  await assert.rejects(access(join(f.directory, "jobs")), { code: "ENOENT" });

  entropy.mock.restore();
  assert.equal((jobResult(await f.runner.run(job(async () => { jobCalls++; })))).status, "completed");
  assert.equal(jobCalls, 1);
});

test("RUN_BUSY rejects before entropy is invoked for the waiting caller", async t => {
  const f = await fixture(t);
  let entropyCalls = 0;
  t.mock.method(runIdEntropy, "bytes", () => bytesFor(entropyCalls++ === 0 ? "10000000" : "20000000"));
  let release!: () => void;
  const entered = Promise.withResolvers<void>();
  const hold = new Promise<void>(resolve => { release = resolve; });
  const first = f.runner.run(job(async () => { entered.resolve(); await hold; }));
  await entered.promise;
  assert.equal(entropyCalls, 1);
  const other = createJobRunner(f.options);
  await assert.rejects(other.run(job(async () => { throw new Error("must not run"); })), code("RUN_BUSY", false));
  assert.equal(entropyCalls, 1);
  release();
  await first;
});

test("malformed history filenames fail allocation before the job starts", async t => {
  const f = await fixture(t);
  await mkdir(join(f.directory, "jobs", "example"), { recursive: true, mode: 0o700 });
  await writeFile(join(f.directory, "jobs", "example", "bad!id.jsonl"), "", { mode: 0o600 });
  let calls = 0;
  await assert.rejects(f.runner.run(job(async () => { calls++; })), code("INVALID_DATA", false));
  assert.equal(calls, 0);
});
