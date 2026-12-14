import { readSavedPrefix } from "./assertions.ts";

import { jobResult } from "./assertions.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { chmod, link, mkdir, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createJobRunner, RunnerError } from "../../index.ts";
import { io } from "../../store/files.ts";
import { code, fixture, job } from "../fixtures.ts";

const indexPath = (directory: string) => join(directory, "results", "jobs", "example.jsonl");

for (const scenario of ["json", "utf8", "fields", "name", "id", "running", "date", "extra-usage", "unsafe-total", "negative",
  "cache", "reasoning", "incomplete", "search-incomplete", "failure", "removed-noop"] as const) {
  test(`invalid saved result (${scenario}) rejects read-only, and explicit rebuild repairs it`, async t => {
    const f = await fixture(t), run = jobResult(await f.runner.run(job(async () => {})));
    const row = structuredClone(run) as unknown as Record<string, unknown>;
    if (scenario === "fields") row.entries = [];
    if (scenario === "name") row.jobId = "other";
    if (scenario === "id") row.runId = "../bad";
    if (scenario === "running") { row.status = "running"; delete row.endedAt; }
    if (scenario === "date") row.startedAt = "not a date";
    if (scenario === "extra-usage") row.tokenUsage = { ...run.summary.llm.tokenUsage, totalTokens: 0 };
    if (scenario === "unsafe-total") row.tokenUsage = { ...run.summary.llm.tokenUsage, inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 };
    if (scenario === "negative") row.tokenUsage = { ...run.summary.llm.tokenUsage, outputTokens: -1 };
    if (scenario === "cache") row.tokenUsage = { ...run.summary.llm.tokenUsage, cacheReadTokens: 1 };
    if (scenario === "reasoning") row.tokenUsage = { ...run.summary.llm.tokenUsage, reasoningTokens: 1 };
    if (scenario === "incomplete") row.tokenUsage = { ...run.summary.llm.tokenUsage, incompleteRequests: 1 };
    if (scenario === "search-incomplete") row.webSearchUsage = { ...run.summary.llm.webSearchUsage, incompleteRequests: 1 };
    if (scenario === "failure") { row.status = "failed"; row.failure = { code: "invented", message: "bad" }; }
    if (scenario === "removed-noop") row.noop = true;
    const body = scenario === "utf8" ? Buffer.from([0xff, 10]) : scenario === "json" ? "{broken}\n" : JSON.stringify(row) + "\n";
    await writeFile(indexPath(f.directory), body);
    const before = await readFile(indexPath(f.directory));
    await assert.rejects(f.runner.getRunResult(run.runId), code("INVALID_DATA"));
    await assert.rejects(f.runner.listJobs(), code("INVALID_DATA"));
    await assert.rejects(f.runner.listRunResults(), code("INVALID_DATA"));
    assert.deepEqual(await readFile(indexPath(f.directory)), before);
    await f.runner.rebuildJobResults();
    assert.deepEqual(JSON.parse((await readFile(indexPath(f.directory), "utf8")).trim()), run);
  });
}

for (const target of ["directory-symlink", "directory-mode", "file-symlink", "file-hardlink", "file-fifo", "file-directory", "file-mode"] as const) {
  test(`published result collections enforce private boundaries: ${target}`, async t => {
    const f = await fixture(t), run = jobResult(await f.runner.run(job(async () => {})));
    const folder = join(f.directory, "results", "jobs"), path = indexPath(f.directory), outside = join(f.parent, "outside");
    await mkdir(outside, { mode: 0o700 });
    const marker = join(outside, "example.jsonl"); await writeFile(marker, "PRIVATE_MARKER", { mode: 0o600 });
    if (target === "directory-symlink") { await rm(folder, { recursive: true }); await symlink(outside, folder); }
    else if (target === "directory-mode") await chmod(folder, 0o755);
    else if (target === "file-mode") await chmod(path, 0o644);
    else {
      await unlink(path);
      if (target === "file-symlink") await symlink(marker, path);
      if (target === "file-hardlink") await link(marker, path);
      if (target === "file-fifo") execFileSync("mkfifo", ["-m", "600", path]);
      if (target === "file-directory") await mkdir(path, { mode: 0o700 });
    }
    await assert.rejects(f.runner.listJobs(), code("IO_FAILED"));
    await assert.rejects(f.runner.listRunResults(), code("IO_FAILED"));
    await assert.rejects(f.runner.getRunResult(run.runId), code("IO_FAILED"));
    await assert.rejects(f.runner.rebuildJobResults(), code("IO_FAILED"));
    assert.equal((await readSavedPrefix(f.runner, f.directory, run.runId))?.at(-1)?.type, "job.end"); // Raw access is independent.
    assert.equal(await readFile(marker, "utf8"), "PRIVATE_MARKER");
  });
}

for (const target of ["mode", "hardlink", "symlink"] as const) {
  test(`queries use published values while rebuild rejects unsafe raw metadata: ${target}`, async t => {
    const f = await fixture(t), run = jobResult(await f.runner.run(job(async () => {})));
    const raw = join(f.directory, "jobs", "example", `${run.runId}.jsonl`), outside = join(f.parent, "outside");
    if (target === "mode") await chmod(raw, 0o644);
    if (target === "hardlink") await link(raw, outside);
    if (target === "symlink") { await writeFile(outside, await readFile(raw), { mode: 0o600 }); await unlink(raw); await symlink(outside, raw); }
    assert.deepEqual(await f.runner.getRunResult(run.runId), run);
    assert.equal((await f.runner.listJobs())[0].runCount, 1);
    assert.deepEqual(await f.runner.listRunResults({ from: "2099-01-01T00:00:00Z" }), []);
    await assert.rejects(f.runner.rebuildJobResults(), code("IO_FAILED"));
  });
}

for (const stage of ["append", "sync", "close"] as const) {
  test(`summary ${stage} failure leaves the authoritative terminal run queryable and never replays it`, async t => {
    const f = await fixture(t), first = jobResult(await f.runner.run(job(async () => {})));
    const open = io.open, write = io.write, sync = io.sync, close = io.close, summaryFds = new Set<number>();
    const opens = t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith("/results/jobs/example.jsonl") && typeof args[1] === "number" && (args[1] & constants.O_APPEND)) summaryFds.add(handle.fd);
      return handle;
    });
    let broken = false, executions = 0;
    const writes = t.mock.method(io, "write", async (handle: FileHandle, bytes: Buffer) => {
      if (stage === "append" && summaryFds.has(handle.fd) && !broken) {
        broken = true; await write(handle, bytes.subarray(0, 20)); throw new Error("PRIVATE_SUMMARY_APPEND");
      }
      return write(handle, bytes);
    });
    const syncs = t.mock.method(io, "sync", async (handle: FileHandle) => {
      if (stage === "sync" && summaryFds.has(handle.fd) && !broken) { broken = true; throw new Error("PRIVATE_SUMMARY_SYNC"); }
      return sync(handle);
    });
    const closes = t.mock.method(io, "close", async (handle: FileHandle) => {
      const isSummary = summaryFds.delete(handle.fd); await close(handle);
      if (stage === "close" && isSummary && !broken) { broken = true; throw new Error("PRIVATE_SUMMARY_CLOSE"); }
    });
    let runId = "";
    await assert.rejects(f.runner.run(job(async () => { executions++; })), cause => {
      code("IO_FAILED", true)(cause);
      assert.ok(cause instanceof RunnerError); assert.equal(cause.phase, "result_append"); runId = cause.runId!; return true;
    });
    opens.mock.restore(); writes.mock.restore(); syncs.mock.restore(); closes.mock.restore();
    assert.equal(executions, 1); assert.ok(broken);
    const end = (await readSavedPrefix(f.runner, f.directory, runId))!.at(-1)!;
    assert.ok(end.type === "job.end" && end.status === "completed");
    if (stage === "append") {
      await assert.rejects(f.runner.getRunResult(runId), code("INVALID_DATA"));
      await assert.rejects(f.runner.listJobs(), code("INVALID_DATA"));
    } else {
      assert.equal((jobResult(await f.runner.getRunResult(runId)))?.status, "completed");
      assert.equal((await f.runner.listJobs())[0].runCount, 2);
    }
    await f.runner.rebuildJobResults();
    const rows = (await readFile(indexPath(f.directory), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(rows.map(row => row.runId).sort(), [first.runId, runId].sort());
    assert.equal((jobResult(await f.runner.run(job(async () => {})))).status, "completed");
  });
}

test("a corrupt result collection refuses execution before job.start and explicit rebuild repairs it", async t => {
  const f = await fixture(t); jobResult(await f.runner.run(job(async () => {})));
  await writeFile(indexPath(f.directory), "broken\n");
  let executions = 0;
  await assert.rejects(f.runner.run(job(async () => { executions++; })), cause => {
    code("INVALID_DATA", false)(cause); assert.ok(cause instanceof RunnerError);
    assert.equal(cause.jobId, "example"); assert.equal(cause.runId, undefined); return true;
  });
  assert.equal(executions, 0);
  await assert.rejects(f.runner.listJobs(), code("INVALID_DATA"));
  await f.runner.rebuildJobResults();
  assert.equal((await readFile(indexPath(f.directory), "utf8")).trim().split("\n").length, 1);
});

test("a partial concurrent summary append never loses or double-counts the completed run", async t => {
  const f = await fixture(t); jobResult(await f.runner.run(job(async () => {})));
  const open = io.open, write = io.write, close = io.close, fds = new Set<number>();
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    const handle = await open(...args); if (String(args[0]).endsWith("/results/jobs/example.jsonl")) fds.add(handle.fd); return handle;
  });
  t.mock.method(io, "close", async (handle: FileHandle) => { fds.delete(handle.fd); await close(handle); });
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), hold = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  let blocked = false;
  t.mock.method(io, "write", async (handle: FileHandle, bytes: Buffer) => {
    if (!fds.has(handle.fd) || blocked) return write(handle, bytes);
    blocked = true;
    const first = await write(handle, bytes.subarray(0, 20)); enter(); await hold;
    const rest = await write(handle, bytes.subarray(first.bytesWritten));
    return { bytesWritten: first.bytesWritten + rest.bytesWritten, buffer: bytes };
  });
  const pending = f.runner.run(job(async () => {}));
  await entered;
  await assert.rejects(f.runner.listJobs(), code("INVALID_DATA"));
  await assert.rejects(f.runner.listRunResults(), code("INVALID_DATA"));
  await assert.rejects(f.runner.rebuildJobResults(), code("RUN_BUSY"));
  release(); const result = jobResult(await pending);
  assert.equal((await f.runner.listJobs())[0].runCount, 2);
  assert.equal((jobResult(await f.runner.getRunResult(result.runId)))?.status, "completed");
});

test("rebuilding holds the same cross-handle lock as execution, while queries remain available", async t => {
  const f = await fixture(t); jobResult(await f.runner.run(job(async () => {})));
  const rename = io.rename;
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), hold = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  t.mock.method(io, "rename", async (...args: Parameters<typeof io.rename>) => {
    if (String(args[1]).endsWith("/results/jobs/example.jsonl")) { enter(); await hold; }
    return rename(...args);
  });
  const pending = f.runner.rebuildJobResults();
  await entered;
  const other = createJobRunner(f.options);
  await assert.rejects(other.rebuildJobResults(), code("RUN_BUSY"));
  await assert.rejects(other.run(job(async () => { assert.fail("busy execution must not start"); })), code("RUN_BUSY", false));
  assert.equal((await other.listJobs())[0].runCount, 1);
  release(); await pending;
  assert.equal((jobResult(await other.run(job(async () => {})))).status, "completed");
});

test("a temporary-name collision never deletes a file this rebuild did not create", async t => {
  const f = await fixture(t); jobResult(await f.runner.run(job(async () => {})));
  const before = await readFile(indexPath(f.directory)), open = io.open;
  let collision = "";
  const mock = t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    if (String(args[0]).includes("/results/") && String(args[0]).endsWith(".tmp")) {
      collision = String(args[0]); await writeFile(collision, "PRIVATE_OTHER_TEMP", { mode: 0o600 });
    }
    return open(...args);
  });
  await assert.rejects(f.runner.rebuildJobResults(), code("IO_FAILED"));
  mock.mock.restore();
  assert.equal(await readFile(collision, "utf8"), "PRIVATE_OTHER_TEMP");
  assert.deepEqual(await readFile(indexPath(f.directory)), before);
  await f.runner.rebuildJobResults();
});

test("failed atomic rebuild keeps the old index, cleans its temp file, and releases the lock", async t => {
  const f = await fixture(t); jobResult(await f.runner.run(job(async () => {})));
  const before = await readFile(indexPath(f.directory)), rename = io.rename;
  const broken = t.mock.method(io, "rename", async (...args: Parameters<typeof io.rename>) => {
    if (String(args[1]).endsWith("/results/jobs/example.jsonl")) throw new Error("PRIVATE_SUMMARY_RENAME");
    return rename(...args);
  });
  await assert.rejects(f.runner.rebuildJobResults(), code("IO_FAILED"));
  assert.deepEqual(await readFile(indexPath(f.directory)), before);
  assert.deepEqual(await readdir(join(f.directory, "results", "jobs")), ["example.jsonl"]);
  broken.mock.restore();
  await f.runner.rebuildJobResults();
  assert.equal((jobResult(await f.runner.run(job(async () => {})))).status, "completed");
});
