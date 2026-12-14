/** Cross-boundary source identity: never rebind a known Writer/discovered source to a cold replacement. */
import assert from "node:assert/strict";
import { recordsJsonl } from "../record-view.ts";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { RunnerError } from "../../index.ts";
import { io } from "../../store/files.ts";
import { Writer } from "../../job/writer.ts";
import { code, fixture, job, records, isRawJobPath } from "../fixtures.ts";
import { jobResult } from "./assertions.ts";

/** A completely legal replacement with the same logical identity/outcome, but forged business facts. */
async function replaceSource(path: string, ledgerFile: string) {
  const before = await readFile(path), original = await stat(path), backup = path + ".original";
  const rows = before.toString().trimEnd().split("\n").map(line => JSON.parse(line));
  for (const row of rows) if (row.type === "job.log" && row.level === "warning") row.level = "info";
  const terminal = rows.at(-1)?.type === "job.end" ? rows.pop() : undefined;
  if (terminal) {
    rows.push({ type: "storage.afterTransaction", callId: "forged-call", runId: terminal.runId,
      at: terminal.at, data: { filePath: ledgerFile, outcome: "committed", elapsedMs: 1 } });
    rows.push(terminal);
  }
  rows.forEach((row, index) => { row.sequence = index + 1; });
  await writeFile(path + ".replacement", recordsJsonl(rows), { mode: 0o600 });
  await writeFile(backup, before, { mode: 0o600 });
  await rename(path + ".replacement", path); // Atomic overwrite: the Writer's old fd now has nlink=0.
  assert.notEqual((await stat(path)).ino, original.ino);
  return { before, backup };
}

for (const boundary of ["end-fsync", "before-readback", "before-result-append"] as const) test(`run rejects valid source replacement at ${boundary} and never publishes forged facts`, async t => {
  const f = await fixture(t), open = io.open, sync = io.sync, append = Writer.prototype.append, close = io.close;
  const rawFds = new Set<number>(); let rawPath = "", replaced = false, original: Awaited<ReturnType<typeof replaceSource>> | undefined;
  let endingFd: number | undefined, executions = 0, fault: RunnerError | undefined;
  const write = io.write;
  t.mock.method(io, "write", async (handle: FileHandle, bytes: Buffer) => {
    if (rawFds.has(handle.fd) && bytes.toString().includes('"type":"job.end"')) endingFd = handle.fd;
    return write(handle, bytes);
  });
  const replace = async () => { replaced = true; original = await replaceSource(rawPath, f.ledgerFile); };
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    const path = String(args[0]);
    if (boundary === "before-result-append" && !replaced && path.endsWith("/results/jobs/example.jsonl")
      && typeof args[1] === "number" && (args[1] & constants.O_APPEND)) await replace();
    const handle = await open(...args);
    if (isRawJobPath(path) && path.endsWith(".tmp")) {
      rawFds.add(handle.fd);
      rawPath = join(dirname(path), path.split("/").at(-1)!.split(".")[1] + ".jsonl");
    }
    return handle;
  });
  t.mock.method(io, "close", async (handle: FileHandle) => { rawFds.delete(handle.fd); await close(handle); });
  t.mock.method(io, "sync", async (handle: FileHandle) => {
    await sync(handle);
    if (boundary === "end-fsync" && !replaced && endingFd === handle.fd) await replace();
  });
  t.mock.method(Writer.prototype, "append", async function (this: Writer, payload: Parameters<Writer["append"]>[0]) {
    await append.call(this, payload);
    // This is AFTER the Writer's own successful append ACK, before execute can start scan().
    if (boundary === "before-readback" && !replaced && payload.type === "job.end") await replace();
  });
  await assert.rejects(f.runner.run(job(async (_services, log) => { executions++; await log.warning("actual attention", undefined); })), cause => {
    code("IO_FAILED", true)(cause); assert.ok(cause instanceof RunnerError); fault = cause;
    assert.equal(cause.jobId, "example"); assert.ok(cause.runId);
    assert.match(JSON.stringify(cause.diagnostic), /identity/); return true;
  });
  assert.equal(executions, 1); assert.ok(replaced && original && fault?.runId); assert.equal(rawFds.size, 0);
  assert.equal(await readFile(join(f.directory, "results", "jobs", "example.jsonl"), "utf8"), "");
  assert.equal(await f.runner.getRunResult(fault.runId), null);
  assert.deepEqual(await readFile(original.backup), original.before);
  const actual = original.before.toString(); assert.match(actual, /"type":"job.log","level":"warning"/); assert.match(actual, /"status":"completed"/);
  const forged = await records(f.directory, "example", fault.runId);
  assert.ok(forged.some(row => row.type === "storage.afterTransaction"));
});

for (const boundary of ["before-audit", "after-beforeCommit-fsync"] as const) test(`Storage pre-audit ${boundary} detects detached source and cannot admit a commit even when caught`, async t => {
  const f = await fixture(t), ledgerBefore = await readFile(f.ledgerFile), renameFile = io.rename, write = io.write, sync = io.sync;
  let path = "", commitFd: number | undefined, replaced = false, committed = false, caught: unknown, lateLogError: unknown, reachedEnd = false;
  t.mock.method(io, "rename", async (...args: Parameters<typeof io.rename>) => {
    await renameFile(...args);
    if (isRawJobPath(args[1]) && String(args[1]).endsWith(".jsonl")) path = String(args[1]);
  });
  t.mock.method(io, "write", async (handle: FileHandle, bytes: Buffer) => {
    if (bytes.toString().includes('"event":"storage.beforeCommit"')) commitFd = handle.fd;
    return write(handle, bytes);
  });
  t.mock.method(io, "sync", async (handle: FileHandle) => {
    await sync(handle);
    if (boundary === "after-beforeCommit-fsync" && !replaced && handle.fd === commitFd) {
      replaced = true; await replaceSource(path, f.ledgerFile);
    }
  });
  await assert.rejects(f.runner.run(job(async ({ storage }, log) => {
    await log.warning("real business fact", undefined);
    if (boundary === "before-audit") { replaced = true; await replaceSource(path, f.ledgerFile); }
    try {
      committed = await storage.applyChanges({ changes: [{ type: "create_procurement" as const, procurement: { id: "p0001", title: "must not commit", area: "fixture", item_ids: [], pending_items: [] } }] });
    } catch (cause) { caught = cause; }
    try { await log.info("cannot acknowledge another fact"); } catch (cause) { lateLogError = cause; }
    reachedEnd = true;
  })), code("IO_FAILED", true));
  assert.ok(replaced && caught && reachedEnd); assert.ok(RunnerError.is(lateLogError));
  assert.equal(lateLogError.jobId, "example"); assert.equal(lateLogError.jobStarted, true);
  assert.equal(committed, false); assert.deepEqual(await readFile(f.ledgerFile), ledgerBefore);
  assert.equal(await readFile(join(f.directory, "results", "jobs", "example.jsonl"), "utf8"), "");
});

for (const boundary of ["discovery-to-scan", "between-source-scans", "before-derived-rename"] as const) test(`rebuild preserves discovered source identity at ${boundary} and keeps the old collection unchanged`, async t => {
  const f = await fixture(t);
  const first = jobResult(await f.runner.run(job(async (_services, log) => { await log.warning("real attention", undefined); })));
  const second = jobResult(await f.runner.run(job(async () => {})));
  const folder = join(f.directory, "jobs", "example"), path = join(folder, `${first.runId}.jsonl`);
  const resultPath = join(f.directory, "results", "jobs", "example.jsonl"), before = await readFile(resultPath);
  const readDirectory = io.readdir, open = io.open, close = io.close;
  let replaced = false, scanned = 0; const sourceReads = new Set<number>();
  const replace = async () => { replaced = true; await replaceSource(path, f.ledgerFile); };
  t.mock.method(io, "readdir", async (...args: Parameters<typeof io.readdir>) => {
    const names = await readDirectory(...args);
    if (boundary === "discovery-to-scan" && !replaced && String(args[0]).endsWith("/results/jobs")) await replace();
    // Force source scan order without relying on randomly generated IDs or readdir order.
    if (String(args[0]).endsWith("/jobs/example")) {
      const order = [`${first.runId}.jsonl`, `${second.runId}.jsonl`];
      return names.sort((a, b) => order.indexOf(String(a)) - order.indexOf(String(b)));
    }
    return names;
  });
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    const name = String(args[0]);
    if (!replaced && (boundary === "between-source-scans" && scanned >= 1 && name.endsWith(`${second.runId}.jsonl`)
      || boundary === "before-derived-rename" && name.includes("/results/") && name.endsWith(".tmp"))) await replace();
    const handle = await open(...args);
    if (isRawJobPath(name) && name.endsWith(".jsonl")) sourceReads.add(handle.fd);
    return handle;
  });
  t.mock.method(io, "close", async (handle: FileHandle) => { if (sourceReads.delete(handle.fd)) scanned++; await close(handle); });
  await assert.rejects(f.runner.rebuildJobResults(), cause => {
    code("IO_FAILED")(cause); assert.ok(cause instanceof RunnerError);
    assert.equal(cause.jobId, "example"); assert.equal(cause.runId, first.runId);
    assert.match(JSON.stringify(cause.diagnostic), /identity/); return true;
  });
  assert.ok(replaced); assert.equal(sourceReads.size, 0); assert.deepEqual(await readFile(resultPath), before);
  assert.deepEqual((await readdir(join(f.directory, "results", "jobs"))).filter(name => name.endsWith(".tmp")), []);
});

test("Writer rejects a replacement parent even when the same raw inode is moved back under the logical path", async t => {
  const f = await fixture(t), append = Writer.prototype.append; let changed = false;
  let rawBefore: number | undefined, rawAfter: number | undefined, parentBefore: number | undefined, parentAfter: number | undefined;
  t.mock.method(Writer.prototype, "append", async function (this: Writer, payload: Parameters<Writer["append"]>[0]) {
    await append.call(this, payload);
    if (payload.type !== "job.end" || changed) return;
    changed = true; const folder = dirname(this.path), moved = folder + ".original";
    parentBefore = (await stat(folder)).ino; rawBefore = (await stat(this.path)).ino;
    await rename(folder, moved); await mkdir(folder, { mode: 0o700 });
    await rename(join(moved, `${this.runId}.jsonl`), this.path);
    rawAfter = (await stat(this.path)).ino; parentAfter = (await stat(folder)).ino;
  });
  await assert.rejects(f.runner.run(job(async () => {})), code("IO_FAILED", true)); assert.equal(changed, true);
  assert.ok(rawBefore && rawAfter && parentBefore && parentAfter);
  assert.equal(rawAfter, rawBefore); assert.notEqual(parentAfter, parentBefore);
  assert.equal(await readFile(join(f.directory, "results", "jobs", "example.jsonl"), "utf8"), "");
});
