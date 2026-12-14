import type { FixtureRunSummary } from "../fixtures.ts";
import { observedLevels } from "../logger.ts";
/** Approved Job result contract: initialization, strict collections, identity, ordering and repair. */
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { appendFile, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { RunnerError } from "../../index.ts";
import { io } from "../../store/files.ts";
import { runIdEntropy } from "../../store/ids.ts";
import { clock } from "../../clock.ts";
import { replaceJobResults as replaceCanonicalSummaries } from "../../job/result-files.ts";
import { emptyLlmUsage as emptyUsage } from "../fixtures/usage.ts";
import { checkJobRunResult, checkJobSummary, type JobRunResult } from "../../job/result-schema.ts";
import { auditEntry, audits, code, fixture, job, llmAudit, rawRecords, runRecords, saveRun, isRawJobPath } from "../fixtures.ts";
import { jobResult, jobResults } from "./assertions.ts";

const at = "2026-01-01T00:00:00.000Z";
async function replaceJobResults(directory: string, owner: string, rows: JobRunResult<FixtureRunSummary>[]) {
  return replaceCanonicalSummaries(await realpath(directory), owner, rows);
}
const resultPath = (directory: string, owner = "example") => join(directory, "results", "jobs", `${owner}.jsonl`);
function result(runId: string, jobId = "example", startedAt = at, endedAt = startedAt): JobRunResult<FixtureRunSummary> {
  return { type: "run.result", logCounts: { info: 0, warning: 0, error: 0 }, runId, jobId, startedAt, endedAt, status: "completed", summary: { llm: emptyUsage(), storage: { writeStats: { commits: 0 } } } };
}
async function source(directory: string, row: JobRunResult<FixtureRunSummary>, terminal = true) {
  const raw = rawRecords(row.runId, row.jobId, row.startedAt);
  if (terminal) raw.push({ type: "job.end", at: row.endedAt, status: "completed" });
  if (terminal) raw.result.at(-1)!.at = row.endedAt;
  return saveRun(directory, row.runId, raw.result, row.jobId);
}

test("targeted Job reads distinguish a cold missing collection from losing its parent after discovery", async t => {
  const f = await fixture(t), row = result("race-result");
  await source(f.directory, row);
  const root = await realpath(f.directory), folder = join(root, "results", "jobs"), path = resultPath(root);
  const moved = join(root, "summaries-away"), options = { jobId: row.jobId };
  await mkdir(folder, { recursive: true, mode: 0o700 });
  assert.equal((await f.runner.listJobs(options))[0].runCount, 0);
  assert.deepEqual(await f.runner.listRunResults(options), []);
  await replaceJobResults(root, row.jobId, [row]);
  const lstat = io.lstat;
  for (const query of [() => f.runner.listJobs(options), () => f.runner.listRunResults(options)]) {
    let observed = false;
    const lookup = t.mock.method(io, "lstat", async (...args: Parameters<typeof io.lstat>) => {
      const stat = await lstat(...args);
      if (String(args[0]) === path) { await rename(folder, moved); observed = true; }
      return stat;
    });
    try {
      await assert.rejects(query(), code("IO_FAILED"));
      assert.equal(observed, true);
    } finally {
      lookup.mock.restore();
      if (observed) await rename(moved, folder);
    }
  }
  assert.deepEqual(await f.runner.listRunResults(options), [row]);
});

test("initial empty result owner is durable before ID/start/business and is queryable as zero", async t => {
  const f = await fixture(t), events: string[] = [], renameFile = io.rename, sync = io.sync;
  const paths = new Map<number, string>(), open = io.open;
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => { const handle = await open(...args); paths.set(handle.fd, String(args[0])); return handle; });
  t.mock.method(io, "rename", async (...args: Parameters<typeof io.rename>) => { await renameFile(...args); events.push(String(args[1]).includes("/results/") ? "collection" : "start"); });
  t.mock.method(io, "sync", async (handle: Parameters<typeof io.sync>[0]) => { await sync(handle); if (paths.get(handle.fd)?.endsWith("/results/jobs")) events.push("directory-sync"); });
  const row = jobResult(await f.runner.run(job(async () => {
    assert.ok(events.indexOf("collection") < events.indexOf("directory-sync"));
    assert.ok(events.indexOf("directory-sync") < events.indexOf("start"));
    assert.equal(await readFile(resultPath(f.directory), "utf8"), "");
    const [zero] = await f.runner.listJobs();
    assert.ok(checkJobSummary(zero)); assert.equal(zero.runCount, 0);
    assert.equal(zero.latestResult, null); assert.equal(zero.updatedAt, null); assert.equal(Object.hasOwn(zero, "writeStats"), false);
    assert.deepEqual(jobResults(await f.runner.listRunResults()), []);
  })));
  assert.ok(checkJobRunResult(row)); assert.deepEqual(jobResult(await f.runner.getRunResult(row.runId)), row);
});

for (const fault of ["collection-rename", "collection-dir-sync", "entropy"] as const) test(`startup ${fault} preserves exact zero-owner boundary and fault identity`, async t => {
  const f = await fixture(t), renameFile = io.rename, sync = io.sync, open = io.open;
  let business = 0; const directories = new Set<number>();
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => { const handle = await open(...args); if (String(args[0]).endsWith("/results/jobs")) directories.add(handle.fd); return handle; });
  t.mock.method(io, "rename", async (...args: Parameters<typeof io.rename>) => {
    if (fault === "collection-rename" && String(args[1]).endsWith("/results/jobs/example.jsonl")) throw new Error("COLLECTION_RENAME");
    return renameFile(...args);
  });
  t.mock.method(io, "sync", async (handle: Parameters<typeof io.sync>[0]) => { if (fault === "collection-dir-sync" && directories.has(handle.fd)) throw new Error("COLLECTION_DIR_SYNC"); return sync(handle); });
  t.mock.method(runIdEntropy, "bytes", () => { throw new Error("ENTROPY_FAILURE"); });
  await assert.rejects(f.runner.run(job(async () => { business++; })), cause => {
    code("IO_FAILED", false)(cause); assert.ok(cause instanceof RunnerError);
    assert.equal(cause.jobId, "example"); assert.equal(cause.runId, undefined); return true;
  });
  assert.equal(business, 0); assert.deepEqual(jobResults(await f.runner.listRunResults()), []);
  const jobs = await f.runner.listJobs();
  assert.equal(jobs.length, fault === "collection-rename" ? 0 : 1);
  if (jobs.length) { assert.equal(jobs[0].runCount, 0); assert.equal(jobs[0].latestResult, null); }
});

test("directory-only owners are visible as zero; execution admission still requires a collection for existing raw history", async t => {
  const f = await fixture(t);
  await mkdir(join(f.directory, "jobs", "residue"), { recursive: true, mode: 0o700 });
  assert.deepEqual(await f.runner.listJobs(), [{ jobId: "residue", runCount: 0, latestResult: null, updatedAt: null }]);
  const row = result("historical"), path = await source(f.directory, row), original = await readFile(path);
  assert.equal((await f.runner.listJobs({ jobId: row.jobId }))[0].runCount, 0);
  assert.equal(await f.runner.getRunResult(row.runId), null);
  await assert.rejects(f.runner.run(job(async () => { assert.fail("must not execute"); })), cause => {
    code("INVALID_DATA", false)(cause); assert.ok(cause instanceof RunnerError); assert.equal(cause.jobId, "example"); assert.equal(cause.runId, undefined); return true;
  });
  await f.runner.rebuildJobResults();
  assert.deepEqual(jobResult(await f.runner.getRunResult(row.runId)), row); assert.deepEqual(await readFile(path), original);
  jobResult(await f.runner.run(job(async () => {}, "residue")));
});

test("published rows stay visible without raw sources; an orphaned result does not reserve its runId", async t => {
  const f = await fixture(t), orphan = result("r00000000");
  await mkdir(f.directory, { mode: 0o700 }); await replaceJobResults(f.directory, "example", [orphan]);
  assert.equal((await f.runner.listJobs())[0].runCount, 1); assert.deepEqual(jobResults(await f.runner.listRunResults()), [orphan]);
  assert.deepEqual(jobResult(await f.runner.getRunResult(orphan.runId)), orphan);
  await assert.rejects(runRecords(f.runner, orphan.runId), code("NOT_FOUND"));
  let draws = 0;
  t.mock.method(runIdEntropy, "bytes", () => { draws++; return new Uint8Array(8).fill(draws > 1 ? 1 : 0); });
  // Allocation looks at raw names only, so the orphan's runId is drawn and used again. The duplicate is refused
  // when the result is appended; the raw file stays and an explicit rebuild replaces the orphan with it.
  await assert.rejects(f.runner.run(job(async () => {})), cause => { code("IO_FAILED", true)(cause); return true; });
  assert.equal(draws, 1);
  assert.equal(await readFile(resultPath(f.directory), "utf8"), JSON.stringify(orphan) + "\n");
  assert.ok((await readFile(join(f.directory, "jobs", "example", `${orphan.runId}.jsonl`), "utf8")).includes('"type":"job.end"'));
  await f.runner.rebuildJobResults();
  const rebuilt = jobResults(await f.runner.listRunResults());
  assert.equal(rebuilt.length, 1); assert.equal(rebuilt[0].runId, orphan.runId); assert.notEqual(rebuilt[0].startedAt, orphan.startedAt);
});

test("an orphaned result of one Job whose runId is reallocated to another Job blocks only the orphan's owner until it is rebuilt", async t => {
  const f = await fixture(t), orphan = result("r00000000", "alpha");
  await mkdir(f.directory, { mode: 0o700 }); await replaceJobResults(f.directory, "alpha", [orphan]);
  let draws = 0; t.mock.method(runIdEntropy, "bytes", () => new Uint8Array(8).fill(draws++ ? draws : 0));
  // Allocation sees no raw file named r00000000 in any Job directory, so Job B takes it; B's own collection has no duplicate.
  const reused = jobResult(await f.runner.run(job(async () => {}, "example")));
  assert.equal(reused.runId, orphan.runId); assert.equal(reused.jobId, "example");
  // Two result files now hold the runId. Queries do not cross-check collections: both rows stay visible.
  const visible = jobResults(await f.runner.listRunResults());
  assert.deepEqual(visible.map(row => row.jobId).sort(), ["alpha", "example"]);
  assert.deepEqual((await f.runner.listJobs()).map(summary => [summary.jobId, summary.runCount]), [["alpha", 1], ["example", 1]]);
  assert.equal((await runRecords(f.runner, orphan.runId)).length, 2);
  // A single lookup returns the row of the Job whose directory holds the raw file, not the first Job by name.
  assert.deepEqual(await f.runner.getRunResult(orphan.runId), reused);
  // Admission validates the owner's own collection against raw ownership: only the orphan's owner is refused.
  let executed = 0;
  await assert.rejects(f.runner.run(job(async () => { executed++; }, "alpha")), cause => { code("INVALID_DATA", false)(cause); return true; });
  assert.equal(executed, 0);
  assert.equal(jobResult(await f.runner.run(job(async () => {}, "gamma"))).status, "completed");
  assert.equal(jobResult(await f.runner.run(job(async () => {}, "example"))).status, "completed");
  // Rebuilding the orphan's owner discards the orphan from its collection; the other Job's rows are untouched.
  await f.runner.rebuildJobResults({ jobId: "alpha" });
  assert.equal(await readFile(resultPath(f.directory, "alpha"), "utf8"), "");
  assert.equal(jobResults(await f.runner.listRunResults()).filter(row => row.runId === orphan.runId).length, 1);
  assert.equal(jobResult(await f.runner.run(job(async () => { executed++; }, "alpha"))).status, "completed");
  assert.equal(executed, 1);
});

test("a runId held only by orphaned results of several Jobs is ambiguous for a single lookup", async t => {
  const f = await fixture(t), one = result("r00000000", "alpha"), two = result("r00000000", "beta"), other = result("r00000001", "alpha");
  await mkdir(f.directory, { mode: 0o700 });
  await replaceJobResults(f.directory, "alpha", [one, other]); await replaceJobResults(f.directory, "beta", [two]);
  assert.deepEqual(jobResult(await f.runner.getRunResult(other.runId)), other);
  await assert.rejects(f.runner.getRunResult(one.runId), code("INVALID_DATA"));
  assert.equal(await f.runner.getRunResult("r00000002"), null);
  // With a raw file under one of the Jobs, that Job's row is the answer.
  await source(f.directory, two);
  assert.deepEqual(jobResult(await f.runner.getRunResult(one.runId)), two);
});

test("an unrelated corrupt saved result file does not block ID allocation; explicit rebuild repairs it", async t => {
  const f = await fixture(t); await mkdir(f.directory, { mode: 0o700 });
  await replaceJobResults(f.directory, "other", []); await writeFile(resultPath(f.directory, "other"), "broken\n");
  let draws = 0; t.mock.method(runIdEntropy, "bytes", () => { draws++; return new Uint8Array(8); });
  assert.equal(jobResult(await f.runner.run(job(async () => {}))).runId, "r00000000");
  assert.equal(draws, 1); assert.equal(await readFile(resultPath(f.directory, "other"), "utf8"), "broken\n");
  await f.runner.rebuildJobResults();
  assert.deepEqual(await readFile(resultPath(f.directory, "other"), "utf8"), "");
});

for (const conflict of ["raw-duplicate", "raw-result-owner", "result-duplicate-across-owners"] as const) test(`identity conflict ${conflict} is never resolved by choosing a winner`, async t => {
  const f = await fixture(t), row = result("same-id");
  await source(f.directory, row); await replaceJobResults(f.directory, "example", [row]);
  if (conflict === "raw-duplicate") await source(f.directory, { ...row, jobId: "other" });
  if (conflict === "raw-result-owner") await replaceJobResults(f.directory, "other", [{ ...row, jobId: "other" }]);
  if (conflict === "result-duplicate-across-owners") {
    await unlink(join(f.directory, "jobs", "example", "same-id.jsonl"));
    await replaceJobResults(f.directory, "other", [{ ...row, jobId: "other" }]);
  }
  const visible = await f.runner.listRunResults();
  assert.equal(visible.length, conflict === "raw-duplicate" ? 1 : 2);
  // Two orphans of one runId are ambiguous; otherwise the row beside the raw file answers.
  if (conflict === "result-duplicate-across-owners") await assert.rejects(f.runner.getRunResult(row.runId), code("INVALID_DATA"));
  else assert.deepEqual(await f.runner.getRunResult(row.runId), row);
  // Admission reads names and the owner's own collection; allocation no longer validates unrelated history.
  if (conflict === "raw-duplicate") await assert.rejects(f.runner.run(job(async () => { assert.fail("must not execute"); }, "new-owner")), code("INVALID_DATA", false));
  else assert.equal(jobResult(await f.runner.run(job(async () => {}, "new-owner"))).status, "completed");
});

test("physical append accepts clock rollback and same-time reverse IDs; sorting and rebuild values are independent", async t => {
  const f = await fixture(t), times = ["2026-02-02T00:00:00.000Z", "2026-02-02T00:00:00.000Z", at, at, at, at];
  let time = 0, draw = 0; t.mock.method(clock, "now", () => times[time++]!);
  t.mock.method(runIdEntropy, "bytes", () => new Uint8Array(8).fill([3, 2, 1][draw++]!));
  const rows: JobRunResult<FixtureRunSummary>[] = [];
  for (let i = 0; i < 3; i++) rows.push(jobResult(await f.runner.run(job(async () => {}))));
  assert.deepEqual((await readFile(resultPath(f.directory), "utf8")).trim().split("\n").map(line => JSON.parse(line)), rows);
  const sorted = [rows[0], rows[1], rows[2]];
  assert.deepEqual(jobResults(await f.runner.listRunResults()), sorted);
  const summary = (await f.runner.listJobs())[0]; assert.deepEqual(summary.latestResult, rows[0]); assert.equal(summary.updatedAt, rows[0].endedAt);
  const zero = (await f.runner.listJobs({ from: "2099-01-01T00:00:00.000Z" }))[0];
  assert.equal(zero.runCount, 0); assert.equal(zero.updatedAt, null); assert.equal(zero.latestResult, null); assert.equal(Object.hasOwn(zero, "writeStats"), false);
  await f.runner.rebuildJobResults();
  assert.deepEqual(jobResults(await f.runner.listRunResults()), sorted);
  assert.deepEqual((await readFile(resultPath(f.directory), "utf8")).trim().split("\n").map(line => JSON.parse(line)), [...rows].reverse());
});

test("overlapping equivalent Job queries each open the collection and return independent values", async t => {
  const f = await fixture(t), first = result("a-first");
  await mkdir(f.directory, { mode: 0o700 });
  await replaceJobResults(f.directory, "example", [first]);
  const file = await realpath(resultPath(f.directory)), open = io.open;
  let opens = 0;
  t.mock.method(io, "open", (...args: Parameters<typeof io.open>) => {
    if (String(args[0]) === file) opens++;
    return open(...args);
  });
  const [[job], results, another] = await Promise.all([
    f.runner.listJobs({ from: at }), f.runner.listRunResults({ from: at.replace(".000", "") }), f.runner.listRunResults({ from: at }),
  ]);
  assert.equal(opens, 3);
  assert.equal(job.runCount, 1); assert.deepEqual(job.latestResult, first); assert.deepEqual(results, [first]);
  results[0].summary.storage.writeStats.commits = 42;
  assert.deepEqual(job.latestResult, first); assert.deepEqual(another, [first]);
});

test("published queries never open raw files, even when replaced or deleted during result reads", async t => {
  const f = await fixture(t), row = jobResult(await f.runner.run(job(async () => {}))), open = io.open;
  const rawPath = join(f.directory, "jobs", "example", `${row.runId}.jsonl`), bytes = await readFile(rawPath);
  const lstat = io.lstat; let lookup = false;
  t.mock.method(io, "lstat", (...args: Parameters<typeof io.lstat>) => {
    // Only a single lookup may check the raw file's name (never its content) to learn the owning Job.
    assert.ok(lookup || !isRawJobPath(args[0]), "list queries must not stat original files or Job owner paths");
    return lstat(...args);
  });
  const getRunResult = async (runId: string) => { lookup = true; try { return await f.runner.getRunResult(runId); } finally { lookup = false; } };
  let fault: "none" | "delete" | "replace" = "none", injected = false;
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    assert.ok(!isRawJobPath(args[0]), "result queries must never open raw payloads");
    if (!injected && fault !== "none" && String(args[0]).endsWith("/results/jobs/example.jsonl")) {
      injected = true;
      if (fault === "delete") await unlink(rawPath);
      else { const replacement = rawPath + ".replacement"; await writeFile(replacement, bytes, { mode: 0o600 }); await rename(replacement, rawPath); }
    }
    return open(...args);
  });
  assert.deepEqual(jobResult(await getRunResult(row.runId)), row); assert.equal((await f.runner.listJobs())[0].runCount, 1);
  for (const next of ["delete", "replace"] as const) {
    fault = next; injected = false;
    assert.deepEqual(await getRunResult(row.runId), row);
    assert.equal(injected, true);
    assert.deepEqual(await f.runner.listRunResults(), [row]);
    if (next === "delete") await writeFile(rawPath, bytes, { mode: 0o600 });
  }
});

test("single-result lookup validates the whole matching collection and stops before later payloads", async t => {
  const f = await fixture(t), row = result("match", "alpha");
  await mkdir(f.directory, { mode: 0o700 });
  await replaceJobResults(f.directory, "alpha", [row]); await replaceJobResults(f.directory, "zeta", []);
  await writeFile(resultPath(f.directory, "zeta"), "bad\n");
  // An orphan has no owner proof, so the lookup keeps reading later collections and meets the bad one.
  await assert.rejects(f.runner.getRunResult(row.runId), code("INVALID_DATA"));
  await source(f.directory, row);
  assert.deepEqual(await f.runner.getRunResult(row.runId), row);
  await assert.rejects(f.runner.getRunResult("absent"), code("INVALID_DATA"));
  await appendFile(resultPath(f.directory, "alpha"), "bad\n");
  await assert.rejects(f.runner.getRunResult(row.runId), code("INVALID_DATA"));
});

test("lookup validates published collections even for an absent ID; records ignore the results directory", async t => {
  const f = await fixture(t), folder = join(f.directory, "results", "jobs");
  await mkdir(join(folder, "example.jsonl"), { recursive: true, mode: 0o700 });
  await assert.rejects(f.runner.getRunResult("absent"), code("IO_FAILED"));
  await assert.rejects(runRecords(f.runner, "absent"), code("NOT_FOUND"));
  await assert.rejects(f.runner.listJobs(), code("IO_FAILED"));
});

test("result replacement between validated read and append never receives the new result", async t => {
  const f = await fixture(t), first = jobResult(await f.runner.run(job(async () => {}))), open = io.open;
  const prefix = await readFile(resultPath(f.directory)), moved = join(f.directory, "results", ".old-owner-file");
  let injected = false, runId = "";
  const opening = t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    const path = String(args[0]);
    if (!injected && path.endsWith("/results/jobs/example.jsonl") && typeof args[1] === "number" && (args[1] & constants.O_APPEND)) {
      injected = true; await rename(path, moved); await writeFile(path, prefix, { mode: 0o600 });
    }
    return open(...args);
  });
  await assert.rejects(f.runner.run(job(async () => {})), cause => {
    code("IO_FAILED", true)(cause); assert.ok(cause instanceof RunnerError); assert.equal(cause.phase, "result_append"); runId = cause.runId!; return true;
  });
  opening.mock.restore(); assert.equal(injected, true);
  assert.deepEqual(await readFile(resultPath(f.directory)), prefix); assert.deepEqual(await readFile(moved), prefix);
  assert.equal((await runRecords(f.runner, runId)).at(-1)?.type, "job.end");
  assert.deepEqual(await f.runner.getRunResult(first.runId), first); assert.equal(await f.runner.getRunResult(runId), null);
  await f.runner.rebuildJobResults(); assert.equal((await f.runner.listJobs())[0].runCount, 2);
});

test("generic results do not impose cross-run business accumulation; all published rows are validated", async t => {
  const f = await fixture(t); await mkdir(f.directory, { mode: 0o700 });
  const a = result("a"), b = result("b"); a.summary.storage.writeStats.commits = Number.MAX_SAFE_INTEGER; b.summary.storage.writeStats.commits = 1;
  await replaceJobResults(f.directory, "example", [a, b]);
  assert.equal((await f.runner.listJobs({ from: "2099-01-01T00:00:00.000Z" }))[0].runCount, 0);
  await f.runner.rebuildJobResults(); assert.equal((await f.runner.listJobs())[0].runCount, 0);
  await appendFile(resultPath(f.directory), JSON.stringify({ ...result("old"), type: "job.run" }) + "\n");
  await assert.rejects(f.runner.listRunResults(), code("INVALID_DATA"));
  await f.runner.rebuildJobResults(); assert.deepEqual(jobResults(await f.runner.listRunResults()), []);
});

test("the same service UUID counts independently in different terminal runs, including failed commits and usage", async t => {
  const f = await fixture(t), callId = "123e4567-e89b-42d3-a456-426614174000";
  for (const runId of ["first", "second"]) {
    const raw = rawRecords(runId), pair = audits(callId, { inputTokens: 7, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }, "search", { searchCalls: 3, complete: true });
    raw.push(llmAudit(pair.before, "request")); raw.push(llmAudit(pair.after, "response"));
    raw.push(llmAudit(pair.after, "response"));
    const commit = auditEntry("storage.afterTransaction", { callId: "storage-" + callId, filePath: f.ledgerFile, elapsedMs: 1, outcome: "committed" });
    raw.push(commit); raw.push(commit);
    raw.push({ type: "job.end", ...(runId === "first" ? { status: "completed" } : { status: "failed", errorCode: "JOB_FAILED", errorMessage: "synthetic" }) });
    await saveRun(f.directory, runId, raw.result);
  }
  await f.runner.rebuildJobResults();
  const [summary] = await f.runner.listJobs();
  assert.equal(summary.runCount, 2);
  for (const run of await f.runner.listRunResults()) {
    assert.deepEqual(run.summary.storage.writeStats, { commits: 1 });
    assert.equal(run.summary.llm.tokenUsage.requests, 1); assert.equal(run.summary.llm.tokenUsage.inputTokens, 7);
    assert.deepEqual(run.summary.llm.webSearchUsage, { searchCalls: 3, incompleteRequests: 0 });
  }
  assert.deepEqual(Object.keys(summary).sort(), ["jobId", "latestResult", "runCount", "updatedAt"]);
  assert.ok(checkJobSummary(summary));
});

test("terminal source survives result append failure; explicit rebuild publishes the identical result", async t => {
  const f = await fixture(t), open = io.open, write = io.write, fds = new Set<number>();
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => { const handle = await open(...args); if (String(args[0]).endsWith("/results/jobs/example.jsonl") && typeof args[1] === "number" && (args[1] & constants.O_APPEND)) fds.add(handle.fd); return handle; });
  const broken = t.mock.method(io, "write", async (handle: Parameters<typeof io.write>[0], bytes: Buffer) => { if (fds.has(handle.fd)) throw new Error("RESULT_APPEND"); return write(handle, bytes); });
  let runId = "";
  await assert.rejects(f.runner.run(job(async (_services, log) => { await log.warning("review", undefined); })), cause => {
    assert.ok(cause instanceof RunnerError); assert.equal(cause.phase, "result_append"); assert.equal(cause.jobId, "example"); assert.equal(cause.jobStarted, true); runId = cause.runId!; return true;
  });
  broken.mock.restore();
  const records = await runRecords(f.runner, runId); assert.equal(records.at(-1)?.type, "job.end");
  assert.equal(jobResult(await f.runner.getRunResult(runId)), null);
  const path = join(f.directory, "jobs", "example", `${runId}.jsonl`), bytes = await readFile(path);
  await f.runner.rebuildJobResults();
  const rebuilt = jobResult(await f.runner.getRunResult(runId))!;
  assert.equal(rebuilt.status, "completed"); assert.equal(((await observedLevels(f.runner, (rebuilt).runId)).warning > 0), true); assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual(jobResults(await f.runner.listRunResults()), [rebuilt]);
});
