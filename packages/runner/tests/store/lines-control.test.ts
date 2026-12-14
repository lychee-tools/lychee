/** Internal lines checkpoints preserve default framing/identity/cleanup contracts. */
import assert from "node:assert/strict";
import { appendFile, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { RunnerError } from "../../errors.ts";
import { io, lines } from "../../store/files.ts";
import { code, fixture, saveRun } from "../fixtures.ts";

const abort = () => new DOMException("Synthetic scan cancellation", "AbortError");

test("lines checkpoint cancellation before setup does zero IO and preserves the exact AbortError", async t => {
  const f = await fixture(t), path = await saveRun(f.directory, "cancel-before-open", []), failure = abort();
  for (const name of ["lstat", "realpath", "open", "read", "close"] as const) {
    t.mock.method(io, name, () => { assert.fail(`Cancelled checkpoint reached ${name}`); });
  }
  await assert.rejects(lines(path, Infinity, () => { throw failure; }).next(), cause => cause === failure);
});

for (const asyncControl of [false, true]) test(`lines ${asyncControl ? "async" : "sync"} checkpoint cancels a large unframed tail between blocks`, async t => {
  const f = await fixture(t), text = "x".repeat(200_000), path = await saveRun(f.directory, "cancel-tail", [], "example", text);
  const failure = abort(), read = io.read, close = io.close;
  let reads = 0, closed = 0;
  t.mock.method(io, "read", async (...args: Parameters<typeof io.read>) => { reads++; return read(...args); });
  t.mock.method(io, "close", async (handle: Parameters<typeof io.close>[0]) => { closed++; await close(handle); });
  function check() { if (reads === 1) throw failure; }
  const reader = lines(path, Infinity, asyncControl ? async () => { await setImmediate(); check(); } : check);
  await assert.rejects(reader.next(), cause => cause === failure);
  assert.equal(reads, 1); assert.equal(closed, 1); assert.equal(await readFile(path, "utf8"), text);
});

for (const suffix of ["second\n", "x".repeat(200_000)]) test(`lines checkpoint cancels before consuming ${suffix.length > 100 ? "a residual tail" : "the next buffered line"}`, async t => {
  const f = await fixture(t), path = await saveRun(f.directory, "cancel-buffered", [], "example", "first\n" + suffix);
  const failure = abort(), read = io.read, close = io.close;
  let cancel = false, reads = 0, closed = 0;
  t.mock.method(io, "read", async (...args: Parameters<typeof io.read>) => { reads++; return read(...args); });
  t.mock.method(io, "close", async (handle: Parameters<typeof io.close>[0]) => { closed++; await close(handle); });
  const reader = lines(path, Infinity, async () => { await setImmediate(); if (cancel) throw failure; });
  assert.deepEqual((await reader.next()).value, { text: "first", endOffset: 6 });
  cancel = true; await assert.rejects(reader.next(), cause => cause === failure);
  assert.equal(reads, 1); assert.equal(closed, 1);
});

for (const target of ["file", "parent"] as const) test(`lines rechecks ${target} identity after an asynchronous checkpoint before buffered delivery`, async t => {
  const f = await fixture(t), path = await saveRun(f.directory, "control-replace", [], "example", "first\nsecond\n"), close = io.close;
  let replace = false, closed = 0;
  t.mock.method(io, "close", async (handle: Parameters<typeof io.close>[0]) => { closed++; await close(handle); });
  const reader = lines(path, Infinity, async () => {
    if (!replace) return;
    replace = false; await setImmediate();
    if (target === "file") {
      await writeFile(path + ".new", "new\n", { mode: 0o600 }); await rename(path + ".new", path);
    } else await rename(dirname(path), dirname(path) + ".moved");
  });
  assert.deepEqual((await reader.next()).value, { text: "first", endOffset: 6 });
  replace = true; await assert.rejects(reader.next(), code("IO_FAILED")); assert.equal(closed, 1);
});

test("lines checkpoint AbortError remains the primary error when close also fails", async t => {
  const f = await fixture(t), path = await saveRun(f.directory, "cancel-close", [], "example", "first\n");
  const failure = abort(), cleanup = new Error("Synthetic close failure"), read = io.read, close = io.close;
  let reads = 0, closed = 0;
  t.mock.method(io, "read", async (...args: Parameters<typeof io.read>) => { reads++; return read(...args); });
  t.mock.method(io, "close", async (handle: Parameters<typeof io.close>[0]) => { await close(handle); closed++; throw cleanup; });
  await assert.rejects(lines(path, Infinity, () => { if (reads) throw failure; }).next(), cause => {
    assert(cause instanceof AggregateError); assert.equal(cause.cause, failure); assert.equal(cause.errors.length, 2);
    assert.equal(cause.errors[0], failure); assert(RunnerError.is(cause.errors[1]));
    assert.equal(cause.errors[1].phase, "close"); assert.equal(cause.errors[1].cause, cleanup); return true;
  });
  assert.equal(closed, 1);
});

test("lines cancellation checkpoint precedes UTF-8 decoding", async t => {
  const f = await fixture(t), path = await saveRun(f.directory, "cancel-decode", []), failure = abort(), read = io.read;
  await writeFile(path, Buffer.from([0xff, 10])); let reads = 0;
  t.mock.method(io, "read", async (...args: Parameters<typeof io.read>) => { reads++; return read(...args); });
  await assert.rejects(lines(path, Infinity, () => { if (reads) throw failure; }).next(), cause => cause === failure);
});

for (const suffix of ["abcdef\n", "abcdef"]) test(`controlled lines retain byte limits on ${suffix.endsWith("\n") ? "complete" : "partial"} data`, async t => {
  const f = await fixture(t), path = await saveRun(f.directory, "control-limit", [], "example", "ok\n" + suffix);
  let checkpoints = 0;
  const reader = lines(path, 5, async () => { checkpoints++; await setImmediate(); });
  assert.deepEqual((await reader.next()).value, { text: "ok", endOffset: 3 });
  await assert.rejects(reader.next(), code("INVALID_DATA")); assert(checkpoints > 1);
});

test("controlled lines preserve initial-size snapshot, UTF-8, offsets and signed zero through short reads", async t => {
  const f = await fixture(t), first = '{"text":"一🙂","zero":-0}\n', original = first + "partial";
  const path = await saveRun(f.directory, "control-framing", [], "example", original), read = io.read;
  t.mock.method(io, "read", (handle: Parameters<typeof io.read>[0], buffer: Buffer, length: number, position: number) => read(handle, buffer, Math.min(length, 2), position));
  const reader = lines(path, 1024, () => setImmediate());
  const row = (await reader.next()).value;
  assert(row && "text" in row); assert.equal(row.text, first.slice(0, -1)); assert.equal(row.endOffset, Buffer.byteLength(first));
  assert(Object.is(JSON.parse(row.text).zero, -0));
  await appendFile(path, " completed\nnot in snapshot\n");
  assert.deepEqual((await reader.next()).value, { partial: true }); assert.equal((await reader.next()).done, true);
});

test("early return still checks identity/close without invoking a cancellation checkpoint during cleanup", async t => {
  const f = await fixture(t), path = await saveRun(f.directory, "control-return", [], "example", "first\nsecond\n"), close = io.close;
  let cancel = false, closed = 0;
  t.mock.method(io, "close", async (handle: Parameters<typeof io.close>[0]) => { closed++; await close(handle); });
  const reader = lines(path, Infinity, () => { if (cancel) throw abort(); });
  await reader.next(); cancel = true;
  await reader.return(undefined); assert.equal(closed, 1);
});
