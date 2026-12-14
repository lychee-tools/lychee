/** Job adapter and incremental lifecycle validation over the shared file-driven reader. */
import assert from "node:assert/strict";
import { fixtureWire } from "../record-view.ts";
import { appendFile, lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { testGuardMs } from "../hang-guard.ts";
import { io } from "../../store/files.ts";
import { code, fixture, rawRecords, saveRun } from "../fixtures.ts";

for (const suffix of ["complete", "partial", "whitespace"] as const) test(`terminal ${suffix} suffix is rejected before job.end delivery`, async t => {
  const f = await fixture(t), raw = rawRecords("terminal");
  raw.push({ type: "job.log", level: "info", event: "before end" }); raw.push({ type: "job.end", status: "completed" });
  const tail = suffix === "complete" ? JSON.stringify({ ...raw.result[1], sequence: 4 }) + "\n" : suffix === "partial" ? "{" : " ";
  await saveRun(f.directory, "terminal", raw.result, "example", tail);
  const controller = new AbortController(), iterator = f.runner.subscribeRecords({ runId: "terminal", signal: controller.signal })[Symbol.asyncIterator]();
  try {
    assert.equal((await iterator.next()).value?.type, "job.start");
    assert.equal((await iterator.next()).value?.type, "job.log");
    await assert.rejects(iterator.next(), code("INVALID_DATA"));
    assert.equal((await iterator.next()).done, true);
  } finally { await iterator.return?.(); controller.abort(); }
});

test("first and ordinary deliveries never prescan later corrupt lines; every record is validated against the consumed prefix", async t => {
  const f = await fixture(t), raw = rawRecords("incremental"); raw.push({ type: "job.log", level: "info", event: "valid prefix" });
  await saveRun(f.directory, "incremental", raw.result, "example", "not-json\n");
  const controller = new AbortController(), iterator = f.runner.subscribeRecords({ runId: "incremental", signal: controller.signal })[Symbol.asyncIterator]();
  try {
    const first = await iterator.next(); assert.equal(first.value?.type, "job.start"); first.value!.sequence = 999;
    assert.equal((await iterator.next()).value?.sequence, 2);
    await assert.rejects(iterator.next(), code("INVALID_DATA"));
  } finally { await iterator.return?.(); controller.abort(); }
});

test("legal job.end closes reader/watcher before delivery and next is automatically done without abort", async t => {
  const f = await fixture(t), raw = rawRecords("done"); raw.push({ type: "job.end", status: "completed" });
  await saveRun(f.directory, "done", raw.result);
  const open = io.open, close = io.close, watch = io.watch, fds = new Set<number>(); let watchers = 0;
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => { const handle = await open(...args); fds.add(handle.fd); return handle; });
  t.mock.method(io, "close", async (handle: Parameters<typeof io.close>[0]) => { fds.delete(handle.fd); await close(handle); });
  t.mock.method(io, "watch", (...args: Parameters<typeof io.watch>) => { const watcher = Reflect.apply(watch, io, args); watchers++; const closeWatch = watcher.close; t.mock.method(watcher, "close", function () { watchers--; return closeWatch.call(watcher); }); return watcher; });
  const controller = new AbortController(), iterator = f.runner.subscribeRecords({ runId: "done", signal: controller.signal })[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value?.type, "job.start");
  assert.equal((await iterator.next()).value?.type, "job.end");
  assert.equal(fds.size, 0); assert.equal(watchers, 0); assert.equal(controller.signal.aborted, false);
  assert.equal((await iterator.next()).done, true); assert.equal((await iterator.next()).done, true);
});

test("return cancels pending next directly; another observer continues through a newline-completed partial and terminal", { timeout: testGuardMs }, async t => {
  const f = await fixture(t), raw = rawRecords("live"), path = await saveRun(f.directory, "live", raw.result);
  const a = new AbortController(), b = new AbortController();
  const first = f.runner.subscribeRecords({ runId: "live", signal: a.signal })[Symbol.asyncIterator]();
  const second = f.runner.subscribeRecords({ runId: "live", signal: b.signal })[Symbol.asyncIterator]();
  try {
    assert.equal((await first.next()).value?.type, "job.start"); assert.equal((await second.next()).value?.type, "job.start");
    const pending = first.next(); assert.ok(first.return); await first.return(); assert.equal((await pending).done, true);
    raw.push({ type: "job.log", level: "info", event: "completed partial" });
    const bytes = JSON.stringify(fixtureWire(raw.result.at(-1))); await appendFile(path, bytes.slice(0, 10));
    const next = second.next(); await appendFile(path, bytes.slice(10) + "\n");
    assert.equal((await next).value?.type, "job.log");
    raw.push({ type: "job.end", status: "completed" }); await appendFile(path, JSON.stringify(raw.result.at(-1)) + "\n");
    assert.equal((await second.next()).value?.type, "job.end"); assert.equal((await second.next()).done, true);
    assert.equal((await readFile(path, "utf8")).split("\n").length, 4);
  } finally { await first.return?.(); await second.return?.(); a.abort(); b.abort(); }
});

for (const conflict of ["runId", "sequence", "jobId", "start-again", "same-event-conflict", "owner-drift"] as const) test(`incremental validator rejects ${conflict} without a whole-file scan`, async t => {
  const f = await fixture(t), raw = rawRecords("bad");
  if (conflict === "same-event-conflict") {
    raw.push({ type: "message.response", callId: "same", data: { message: "changed", outcome: "buffered" } });
    raw.push({ type: "message.response", callId: "same", data: { message: "other", outcome: "buffered" } });
  } else if (conflict === "owner-drift") {
    raw.push({ type: "storage.beforeCommit", callId: "same", data: { filePath: "/tmp/synthetic.yaml", changed: false, sha256: "a".repeat(64) } });
    raw.push({ type: "message.request", callId: "same", data: { message: "elsewhere" } });
  } else {
    raw.push({ type: "job.log", level: "info", event: "invalid" });
    if (conflict === "runId") raw.result[1].runId = "another";
    if (conflict === "sequence") raw.result[1].sequence = 3;
    if (conflict === "jobId") raw.result[0].data = { jobId: "another" };
    if (conflict === "start-again") raw.result[1] = { ...raw.result[0], sequence: 2 };
  }
  await saveRun(f.directory, "bad", raw.result);
  const controller = new AbortController(), iterator = f.runner.subscribeRecords({ runId: "bad", signal: controller.signal })[Symbol.asyncIterator]();
  try {
    if (conflict !== "jobId") assert.equal((await iterator.next()).value?.type, "job.start");
    if (conflict === "same-event-conflict" || conflict === "owner-drift") assert.equal((await iterator.next()).done, false);
    await assert.rejects(iterator.next(), code("INVALID_DATA"));
    await assert.rejects(f.runner.rebuildJobResults(), code("INVALID_DATA"));
  } finally { await iterator.return?.(); controller.abort(); }
});

for (const mutation of ["file", "parent-with-original-inode"] as const) test(`public Job subscription preserves discovery pins through setup: ${mutation}`, async t => {
  const f = await fixture(t), raw = rawRecords("discovered");
  raw.push({ type: "job.log", level: "info", event: "ORIGINAL" }); raw.push({ type: "job.end", status: "completed" });
  const path = await realpath(await saveRun(f.directory, "discovered", raw.result)), parent = dirname(path);
  const original = await lstat(path), originalParent = await lstat(parent);
  const replacement = path + ".replacement";
  await writeFile(replacement, (await readFile(path, "utf8")).replace("ORIGINAL", "REPLACEMENT"), { mode: 0o600 });
  const stat = io.lstat, read = io.read; let checks = 0, changed = false, reads = 0;
  t.mock.method(io, "lstat", async (...args: Parameters<typeof io.lstat>) => {
    // First named stat belongs to runFiles/capturePublishedFile. The second is
    // reader setup, after BOTH discovery pins have been captured. Only real IO changes.
    if (String(args[0]) === path && ++checks === 2) {
      changed = true;
      if (mutation === "file") await rename(replacement, path);
      else {
        const moved = join(dirname(parent), `.${basename(parent)}.original`);
        await rename(parent, moved); await mkdir(parent, { mode: 0o700 });
        await rename(join(moved, basename(path)), path);
      }
    }
    return stat(...args);
  });
  t.mock.method(io, "read", (...args: Parameters<typeof io.read>) => { reads++; return read(...args); });
  const controller = new AbortController(), delivered: unknown[] = [];
  const iterator = f.runner.subscribeRecords({ runId: "discovered", signal: controller.signal })[Symbol.asyncIterator]();
  try {
    await assert.rejects((async () => {
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) delivered.push(next.value);
    })(), code("IO_FAILED"));
    assert.equal(changed, true); assert.deepEqual(delivered, []); assert.equal(reads, 0);
    assert.equal((await iterator.next()).done, true);
    const current = await lstat(path), currentParent = await lstat(parent);
    if (mutation === "file") {
      assert.notEqual(current.ino, original.ino); assert.equal(currentParent.ino, originalParent.ino);
    } else {
      assert.equal(current.ino, original.ino); assert.notEqual(currentParent.ino, originalParent.ino);
    }
    // A fresh observation can capture the now-current identities and replay to EOF.
    const replay = await Array.fromAsync(f.runner.subscribeRecords({ runId: "discovered", signal: controller.signal }));
    assert.deepEqual(replay.map(record => record.type), ["job.start", "job.log", "job.end"]);
    assert.ok(replay[1].type === "job.log" && replay[1].level === "info"); assert.equal(replay[1].event, mutation === "file" ? "REPLACEMENT" : "ORIGINAL");
  } finally { await iterator.return?.(); controller.abort(); }
});

test("unknown target fails lazily with NOT_FOUND; abort is normal completion and no retired lookup API exists", async t => {
  const f = await fixture(t), controller = new AbortController();
  assert.equal("getRunEntries" in f.runner, false);
  const iterator = f.runner.subscribeRecords({ runId: "absent", signal: controller.signal })[Symbol.asyncIterator]();
  await assert.rejects(iterator.next(), { name: "RunnerError", code: "NOT_FOUND", message: "The requested resource does not exist." });
  const invalid = f.runner.subscribeRecords({ runId: "absent", signal: {} as AbortSignal });
  await assert.rejects(Array.fromAsync(invalid), { name: "RunnerError", code: "INVALID_ARGUMENT", phase: "subscription.signal" });
  controller.abort();
  assert.equal((await f.runner.subscribeRecords({ runId: "absent", signal: controller.signal })[Symbol.asyncIterator]().next()).done, true);
});
