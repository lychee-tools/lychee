import { recordsJsonl } from "../record-view.ts";
import assert from "node:assert/strict";
import { appendFile, chmod, link, mkdir, readFile, readdir, realpath, rename, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { createJobRunner } from "../../index.ts";
import type { ObservedJobs } from "../record-check.ts";
import { hasCode, io, lines } from "../../store/files.ts";
import { code, fixture, job, logsOf, rawRecords, saveRun } from "../fixtures.ts";

async function firstRecord(runner: ObservedJobs<{ type: string }>, runId: string) {
  const controller = new AbortController(), iterator = runner.subscribeRecords({ runId, signal: controller.signal })[Symbol.asyncIterator]();
  try { return await iterator.next(); }
  finally { controller.abort(); await iterator.return?.(); }
}
async function activeId(directory: string): Promise<string> {
  const names = (await readdir(join(directory, "jobs", "example"))).filter(name => name.endsWith(".jsonl"));
  assert.equal(names.length, 1); return names[0].slice(0, -6);
}
function completeRecords(text: string): Array<Record<string, unknown>> {
  return text.split("\n").slice(0, -1).map(line => JSON.parse(line));
}

for (const target of ["root-mode", "jobs-symlink", "job-symlink", "lock-symlink", "file-symlink", "file-mode", "file-hardlink", "file-fifo", "file-directory"]) {
  test(`private file boundaries reject ${target}`, async t => {
    const f = await fixture(t);
    await mkdir(f.directory, { mode: 0o700 });
    const outside = join(f.parent, "outside");
    await mkdir(outside, { mode: 0o700 });
    let query = false;
    if (target === "root-mode") await chmod(f.directory, 0o755);
    else if (target === "jobs-symlink") await symlink(outside, join(f.directory, "jobs"));
    else if (target === "job-symlink") { await mkdir(join(f.directory, "jobs"), { mode: 0o700 }); await symlink(outside, join(f.directory, "jobs", "example")); }
    else if (target === "lock-symlink") {
      await mkdir(join(f.directory, "locks"), { mode: 0o700 });
      await writeFile(join(outside, "lock"), "untouched", { mode: 0o600 });
      await symlink(join(outside, "lock"), join(f.directory, "locks", "jobs.lock"));
    } else {
      query = true;
      const raw = rawRecords("private"), path = await saveRun(f.directory, "private", raw.result);
      if (target === "file-mode") await chmod(path, 0o644);
      else if (target === "file-hardlink") await link(path, join(outside, "copy"));
      else {
        await unlink(path);
        if (target === "file-symlink") { await writeFile(join(outside, "data"), "untouched", { mode: 0o600 }); await symlink(join(outside, "data"), path); }
        if (target === "file-fifo") execFileSync("mkfifo", ["-m", "600", path]);
        if (target === "file-directory") await mkdir(path, { mode: 0o700 });
      }
    }
    if (query) {
      await assert.rejects(firstRecord(f.runner, "private"), code("IO_FAILED"));
      await assert.rejects(f.runner.rebuildJobResults(), code("IO_FAILED"));
      assert.equal(await f.runner.getRunResult("private"), null);
      assert.deepEqual(await f.runner.listRunResults(), []);
      assert.equal((await f.runner.listJobs())[0].runCount, 0);
    } else await assert.rejects(f.runner.run(job(async () => { throw new Error("must not execute"); })), code("IO_FAILED", false));
  });
}

test("root directory aliases share both history and the jobs lock", async t => {
  const f = await fixture(t);
  await mkdir(f.directory, { mode: 0o700 });
  const alias = join(f.parent, "alias"); await symlink(f.directory, alias);
  const other = createJobRunner({ ...f.options, recordDirectory: alias });
  const result = await f.runner.run(job(async () => {
    const runId = await activeId(f.directory);
    assert.equal(await other.getRunResult(runId), null);
    assert.equal((await firstRecord(other, runId)).value.type, "job.start");
    await assert.rejects(other.run(job(async () => {})), code("RUN_BUSY", false));
  }));
  assert.ok("jobId" in result);
  assert.equal((await other.getRunResult(result.runId))?.status, "completed");
});

test("invalid names, paths, option properties and accessor values are rejected without IO", async t => {
  const f = await fixture(t);
  for (const directory of ["", "relative", "~/state", "/tmp/bad\0name", "/tmp/\ud800"]) {
    assert.throws(() => createJobRunner({ ...f.options, recordDirectory: directory }), code("INVALID_ARGUMENT"));
  }
  for (const query of [f.runner.getRunResult, (runId: string) => firstRecord(f.runner, runId)]) {
    for (const runId of ["../escape", "a/b", "a\\b", "", ".", "x".repeat(129)]) {
      await assert.rejects(query(runId), code("INVALID_ARGUMENT"));
    }
  }
  for (const args of [[], [undefined], ["safe", { limit: 1 }]]) {
    await assert.rejects(Reflect.apply(f.runner.getRunResult, undefined, args), code("INVALID_ARGUMENT"));
  }
  await assert.rejects(f.runner.listJobs({ jobId: "Example" }), code("INVALID_ARGUMENT"));
  let getterCalls = 0;
  await assert.rejects(f.runner.listRunResults({ get jobId() { getterCalls++; return "example"; } }), code("INVALID_ARGUMENT"));
  assert.equal(getterCalls, 0);
});

for (const stage of ["start-write", "rename", "publish-sync"]) {
  test(`failure at ${stage} never starts the job or hides the IO failure`, async t => {
    const f = await fixture(t);
    const paths = new Map<number, string>(), open = io.open, sync = io.sync;
    t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => { const handle = await open(...args); paths.set(handle.fd, String(args[0])); return handle; });
    if (stage === "start-write") t.mock.method(io, "write", async () => { throw new Error("PRIVATE_START_WRITE"); });
    if (stage === "rename") t.mock.method(io, "rename", async () => { throw new Error("PRIVATE_RENAME"); });
    let published = false;
    if (stage === "publish-sync") {
      const rename = io.rename;
      t.mock.method(io, "rename", async (...args: Parameters<typeof io.rename>) => { const result = await rename(...args); published = true; return result; });
      t.mock.method(io, "sync", async (handle: FileHandle) => {
        if (published && paths.get(handle.fd)?.endsWith("/example")) throw new Error("PRIVATE_DIRECTORY_SYNC");
        return sync(handle);
      });
    }
    let calls = 0;
    await assert.rejects(f.runner.run(job(async () => { calls++;  })), code("IO_FAILED", false));
    assert.equal(calls, 0);
    const names = await readdir(join(f.directory, "jobs", "example")).catch(cause => { if (hasCode(cause, "ENOENT")) return []; throw cause; });
    assert.ok(names.every(name => !name.endsWith(".tmp")));
    if (stage !== "publish-sync") assert.deepEqual(names, []);
    else assert.deepEqual(await f.runner.listRunResults(), []);
  });
}

for (const stage of ["partial-log", "log-sync", "end-write", "partial-end", "end-sync"]) {
  test(`append failure ${stage} keeps only observed complete records and releases the lock`, async t => {
    const f = await fixture(t), originalWrite = io.write, originalSync = io.sync;
    let fault = false, failures = 0, endFd: number | undefined;
    const writeMock = t.mock.method(io, "write", async (handle: FileHandle, bytes: Buffer) => {
      const line = bytes.toString();
      if (fault && line.includes('"type":"job.end"')) endFd = handle.fd;
      const chosen = stage === "partial-log" && line.includes('"type":"job.log"')
        || ["end-write", "partial-end"].includes(stage) && line.includes('"type":"job.end"');
      if (fault && chosen) {
        failures++;
        if (stage === "partial-log") await originalWrite(handle, bytes.subarray(0, 10));
        // The complete JSON object without its newline is still an unpublished end line.
        if (stage === "partial-end") await originalWrite(handle, bytes.subarray(0, bytes.length - 1));
        throw new Error("PRIVATE_APPEND_FAILURE");
      }
      return originalWrite(handle, bytes);
    });
    const syncMock = t.mock.method(io, "sync", async (handle: FileHandle) => {
      if (fault && (stage === "log-sync" && (await handle.stat()).isFile() || stage === "end-sync" && handle.fd === endFd)) {
        failures++; throw new Error("PRIVATE_FSYNC");
      }
      return originalSync(handle);
    });
    let runId = "", executions = 0;
    await assert.rejects(f.runner.run(job(async (_services, log) => {
      executions++; runId = await activeId(f.directory);
      await log.warning("known good", undefined); fault = true;
      if (stage === "partial-log" || stage === "log-sync") {
        await assert.rejects(log.info("fails"), code("IO_FAILED", true));
        await assert.rejects(log.info("never written"), code("IO_FAILED", true));
      }
    })), cause => { code("IO_FAILED", true)(cause); assert.equal((cause as { runId: string }).runId, runId); return true; });
    assert.equal(executions, 1); assert.equal(failures, 1);
    writeMock.mock.restore(); syncMock.mock.restore();
    const raw = await readFile(join(f.directory, "jobs", "example", `${runId}.jsonl`), "utf8");
    assert.ok(raw.includes("known good")); assert.ok(!raw.includes("never written"));
    // A visible complete end is distinct from successful result publication after fsync.
    assert.equal(await f.runner.getRunResult(runId), null);
    const entries = completeRecords(raw), completeEnd = stage === "end-sync";
    assert.equal(entries.some(entry => (entry.type === "job.log" && entry.level === "warning")), true);
    assert.equal(entries.some(entry => entry.type === "job.end"), completeEnd);
    if (stage === "partial-end") {
      assert.doesNotMatch(raw, /PRIVATE_FINAL_RESULT/);
      assert.doesNotMatch(JSON.stringify(entries), /PRIVATE_FINAL_RESULT/);
    }
    assert.equal((await f.runner.run(job(async () => {}))).status, "completed");
  });
}

test("short writes are completed before a log promise resolves", async t => {
  const f = await fixture(t), write = io.write;
  t.mock.method(io, "write", (handle: FileHandle, bytes: Buffer) => write(handle, bytes.subarray(0, Math.min(7, bytes.length))));
  const result = await f.runner.run(job(async (_services, log) => { await log.info("long line", { large: "x".repeat(1000) });  }));
  assert.ok("jobId" in result);
  assert.equal((await f.runner.getRunResult(result.runId))?.status, "completed");
  assert.equal((await logsOf(f.runner, result.runId)).length, 1);
});

test("rebuild lines retain snapshot semantics, byte offsets, UTF-8 and signed zero", async t => {
  const f = await fixture(t), path = await saveRun(f.directory, "snapshot", []);
  const first = '{"padding":"' + "x".repeat(65522) + '🙂","signed":-0}\n';
  await writeFile(path, first + '{"second":true}\npartial');
  const reader = lines(path), initial = await reader.next();
  assert.ok(!initial.done && "text" in initial.value);
  assert.equal(initial.value.text, first.slice(0, -1));
  assert.ok(Object.is(JSON.parse(initial.value.text).signed, -0));
  assert.equal(initial.value.endOffset, Buffer.byteLength(first));
  await appendFile(path, " completed\nnew line\n");
  const second = await reader.next();
  assert.ok(!second.done && "text" in second.value);
  assert.equal(second.value.text, '{"second":true}');
  assert.equal(second.value.endOffset, Buffer.byteLength(first + '{"second":true}\n'));
  assert.deepEqual((await reader.next()).value, { partial: true });
  assert.equal((await reader.next()).done, true);
});
for (const suffix of ["abcdef\n", "abcdef"]) {
  test(`rebuild lines enforce a finite limit on ${suffix.endsWith("\n") ? "complete" : "partial"} data`, async t => {
    const f = await fixture(t), path = await saveRun(f.directory, "limit", [], "example", "ok\n" + suffix);
    const reader = lines(path, 5);
    assert.deepEqual((await reader.next()).value, { text: "ok", endOffset: 3 });
    await assert.rejects(reader.next(), code("INVALID_DATA"));
  });
}
test("rebuild lines close on early exit and accept short reads without changing offsets", async t => {
  const f = await fixture(t), path = await saveRun(f.directory, "short-read", [], "example", "一🙂\ntwo\n"), read = io.read, close = io.close;
  let closed = 0;
  t.mock.method(io, "read", (handle: FileHandle, buffer: Buffer, length: number, position: number) => read(handle, buffer, Math.min(length, 2), position));
  t.mock.method(io, "close", async (handle: FileHandle) => { closed++; await close(handle); });
  for await (const line of lines(path)) { assert.deepEqual(line, { text: "一🙂", endOffset: 8 }); break; }
  assert.equal(closed, 1);
});

for (const phase of ["read", "decode", "record_size"]) {
  test(`rebuild lines retain primary ${phase} and close failure with the primary as cause`, async t => {
    const f = await fixture(t), path = await saveRun(f.directory, "double-failure", [], "example", "oversized\n"), close = io.close;
    const readFailure = new Error("SYNTHETIC_READ_FAILURE"), closeFailure = new Error("SYNTHETIC_CLOSE_FAILURE");
    if (phase === "decode") await writeFile(path, Buffer.from([0xff, 10]));
    if (phase === "read") t.mock.method(io, "read", async () => { throw readFailure; });
    let closed = 0;
    t.mock.method(io, "close", async (handle: FileHandle) => { await close(handle); closed++; throw closeFailure; });
    await assert.rejects(lines(path, phase === "record_size" ? 3 : Infinity).next(), cause => {
      assert.ok(cause instanceof AggregateError);
      assert.equal(cause.errors.length, 2);
      const [primary, cleanup] = cause.errors;
      code(phase === "read" ? "IO_FAILED" : "INVALID_DATA")(primary);
      assert.equal(primary.phase, phase); assert.equal(cause.cause, primary);
      if (phase === "read") assert.equal(primary.cause, readFailure);
      code("IO_FAILED")(cleanup); assert.equal(cleanup.phase, "close"); assert.equal(cleanup.cause, closeFailure);
      return true;
    });
    assert.equal(closed, 1); // The injected failure happened after the descriptor was actually released.
  });
}
for (const exit of ["completion", "return"]) {
  test(`rebuild lines report a lone close failure on ${exit} without duplicate aggregation`, async t => {
    const f = await fixture(t), path = await saveRun(f.directory, "close-only", [], "example", "ok\n"), close = io.close;
    const closeFailure = new Error("SYNTHETIC_CLOSE_FAILURE"), reader = lines(path);
    await reader.next();
    t.mock.method(io, "close", async (handle: FileHandle) => { await close(handle); throw closeFailure; });
    await assert.rejects(exit === "return" ? reader.return(undefined) : reader.next(), cause => {
      code("IO_FAILED")(cause); assert.ok(!(cause instanceof AggregateError));
      assert.equal((cause as Error).cause, closeFailure); return true;
    });
  });
}
for (const stage of ["before-open", "after-read", "buffered-next", "return", "during-close"]) {
  test(`rebuild lines reject named inode replacement at ${stage} and close once`, async t => {
    const f = await fixture(t), path = await saveRun(f.directory, "replaced", [], "example", "old\nbuffered\n");
    const replacement = path + ".replacement", open = io.open, read = io.read, close = io.close;
    await writeFile(replacement, "new\n", { mode: 0o600 });
    let replaced = false, closed = 0;
    const replace = async () => { if (!replaced) { replaced = true; await rename(replacement, path); } };
    t.mock.method(io, "close", async (handle: FileHandle) => { await close(handle); closed++; if (stage === "during-close") await replace(); });
    if (stage === "before-open") t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => { await replace(); return open(...args); });
    if (stage === "after-read") t.mock.method(io, "read", async (...args: Parameters<typeof io.read>) => { const result = await read(...args); await replace(); return result; });
    const reader = lines(path);
    if (["before-open", "after-read"].includes(stage)) await assert.rejects(reader.next(), code("IO_FAILED"));
    else {
      assert.deepEqual((await reader.next()).value, { text: "old", endOffset: 4 });
      if (stage === "during-close") {
        assert.deepEqual((await reader.next()).value, { text: "buffered", endOffset: 13 });
        await assert.rejects(reader.next(), code("IO_FAILED"));
      } else {
        await replace();
        await assert.rejects(stage === "return" ? reader.return(undefined) : reader.next(), code("IO_FAILED"));
      }
    }
    assert.equal(replaced, true); assert.equal(closed, 1);
  });
}
for (const mutation of ["delete", "truncate", "mode", "hardlink", "parent-replace", "parent-mode", "parent-symlink"]) {
  test(`rebuild lines detect ${mutation} on early return even with an unread buffered prefix`, async t => {
    const f = await fixture(t), path = await saveRun(f.directory, "mutated", [], "example", "old\nbuffered\n"), reader = lines(path);
    const original = await io.lstat(path), parent = dirname(path);
    await reader.next();
    if (mutation === "delete") await unlink(path);
    if (mutation === "truncate") await truncate(path, 0);
    if (mutation === "mode") await chmod(path, 0o644);
    if (mutation === "hardlink") await link(path, join(f.parent, "linked"));
    if (mutation === "parent-mode") await chmod(parent, 0o755);
    if (mutation.startsWith("parent-") && mutation !== "parent-mode") {
      const moved = parent + ".moved"; await rename(parent, moved);
      if (mutation === "parent-symlink") await symlink(moved, parent);
      else { await mkdir(parent, { mode: 0o700 }); await rename(join(moved, "mutated.jsonl"), path); }
      const named = await io.lstat(path);
      assert.equal(named.ino, original.ino); assert.equal(named.dev, original.dev); // Parent pin, not a file-inode change.
    }
    await assert.rejects(reader.return(undefined), code("IO_FAILED"));
  });
}
test("rebuild lines retain terminal identity validation and a simultaneous close failure", async t => {
  const f = await fixture(t), path = await saveRun(f.directory, "return-double", [], "example", "ok\n"), reader = lines(path), close = io.close;
  await reader.next(); await unlink(path);
  t.mock.method(io, "close", async (handle: FileHandle) => { await close(handle); throw new Error("SYNTHETIC_CLOSE_FAILURE"); });
  await assert.rejects(reader.return(undefined), cause => {
    assert.ok(cause instanceof AggregateError); assert.equal(cause.errors.length, 2);
    code("IO_FAILED")(cause.errors[0]); code("IO_FAILED")(cause.errors[1]);
    assert.equal(cause.errors[1].phase, "close"); assert.equal(cause.cause, cause.errors[0]); return true;
  });
});
test("rebuild lines preserve close failure plus a later named-path failure", async t => {
  const f = await fixture(t), path = await saveRun(f.directory, "close-path", [], "example", "ok\n"), reader = lines(path), close = io.close;
  await reader.next();
  t.mock.method(io, "close", async (handle: FileHandle) => { await close(handle); await unlink(path); throw new Error("SYNTHETIC_CLOSE_FAILURE"); });
  await assert.rejects(reader.next(), cause => {
    assert.ok(cause instanceof AggregateError); assert.equal(cause.errors.length, 2);
    code("IO_FAILED")(cause.errors[0]); code("IO_FAILED")(cause.errors[1]);
    assert.equal(cause.errors[0].phase, "close"); assert.equal(cause.cause, cause.errors[0]); return true;
  });
});
test("rebuild lines allow growth during read and close but never read beyond the initial size", async t => {
  const f = await fixture(t), path = await saveRun(f.directory, "append-safe", [], "example", "old\n"), read = io.read, close = io.close;
  let bytes = 0;
  t.mock.method(io, "read", async (...args: Parameters<typeof io.read>) => { const result = await read(...args); bytes += result.bytesRead; await appendFile(path, "after-read\n"); return result; });
  t.mock.method(io, "close", async (handle: FileHandle) => { await close(handle); await appendFile(path, "after-close\n"); });
  const observed = [];
  for await (const line of lines(path)) observed.push(line);
  assert.deepEqual(observed, [{ text: "old", endOffset: 4 }]); assert.equal(bytes, 4);
  assert.equal(await readFile(path, "utf8"), "old\nafter-read\nafter-close\n");
});
test("rebuild lines metadata checks do not rescan a paused reader's body", async t => {
  const f = await fixture(t), path = await saveRun(f.directory, "bounded", [], "example", "first\n" + "unconsumed\n".repeat(20_000)), read = io.read;
  let bytes = 0;
  t.mock.method(io, "read", async (...args: Parameters<typeof io.read>) => { const result = await read(...args); bytes += result.bytesRead; return result; });
  const reader = lines(path); assert.deepEqual((await reader.next()).value, { text: "first", endOffset: 6 });
  assert.equal(bytes, 64 * 1024); await reader.return(undefined); assert.equal(bytes, 64 * 1024);
});
test("rebuild rejects a raw-file replacement during scan without publishing old-identity results", async t => {
  const f = await fixture(t), raw = rawRecords("replace-rebuild"); raw.push({ type: "job.end", status: "completed" });
  const path = await saveRun(f.directory, "replace-rebuild", raw.result), canonical = await realpath(path);
  await f.runner.rebuildJobResults();
  const summaryPath = join(f.directory, "results", "jobs", "example.jsonl"), summaryBefore = await readFile(summaryPath);
  const replacement = path + ".replacement", next = rawRecords("replace-rebuild");
  next.push({ type: "job.log", level: "warning", event: "replacement" });
  next.push({ type: "job.end", status: "failed", errorCode: "JOB_FAILED", errorMessage: "Synthetic failure" });
  await writeFile(replacement, recordsJsonl(next.result), { mode: 0o600 });
  const open = io.open, read = io.read, paths = new Map<number, string>(); let replaced = false;
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => { const handle = await open(...args); paths.set(handle.fd, String(args[0])); return handle; });
  t.mock.method(io, "read", async (...args: Parameters<typeof io.read>) => {
    const result = await read(...args);
    if (!replaced && paths.get(args[0].fd) === canonical) { replaced = true; await rename(replacement, path); }
    return result;
  });
  await assert.rejects(f.runner.rebuildJobResults(), code("IO_FAILED")); assert.equal(replaced, true);
  assert.deepEqual(await readFile(summaryPath), summaryBefore);
});
