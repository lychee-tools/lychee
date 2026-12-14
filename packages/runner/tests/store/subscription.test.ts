import { createConversationRunner, type ConversationRecord, type JobRecord } from "../../index.ts";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { type FSWatcher } from "node:fs";
import { appendFile, chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { hangGuardMs } from "../hang-guard.ts";
import { promisify } from "node:util";
import { checkFixtureRecord as checkRunRecord } from "../record-check.ts";
import { conversationSubscription } from "../../conversation/subscription.ts";
import { error, RunnerError } from "../../errors.ts";
import { io } from "../../store/files.ts";
import { subscribeFileRecords } from "../../store/subscription.ts";

type RunRecord = JobRecord | ConversationRecord;


const at = "2026-01-01T00:00:00.000Z";
const start = { runId: "r00000001", sequence: 1, at, type: "job.start", jobId: "example" };
const log = (sequence: number, event = "fact") => ({ runId: start.runId, sequence, at, type: "job.log" as const, level: "info" as const, event });
const end = (sequence: number) => ({ runId: start.runId, sequence, at, type: "job.end", status: "completed" });
const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row) + "\n").join("");
function code(expected: string) { return (cause: unknown) => RunnerError.is(cause) && cause.code === expected; }
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Timed out")), hangGuardMs); })]); }
  finally { clearTimeout(timer); }
}
async function until(predicate: () => boolean) {
  await within((async () => { while (!predicate()) await new Promise(resolve => setTimeout(resolve, 1)); })());
}
function validator(terminal = true, conversation = false) {
  let sequence = 0, ended = false;
  return {
    observe(record: unknown): asserts record is RunRecord {
      if (!checkRunRecord(record)) throw error("INVALID_DATA", "subscription.record");
      if (record.sequence !== sequence + 1 || ended
        || (sequence === 0 && record.type !== (conversation ? "conversation.info" : "job.start"))) throw error("INVALID_DATA", "test.stream");
      sequence++; ended = terminal && record.type === "job.end";
    },
    validatePrefix() { if (!sequence) throw error("INVALID_DATA", "test.header"); },
    isTerminal() { return ended; },
  };
}
async function fixture(t: TestContext, text = jsonl(start)) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "runner-file-subscription-")));
  await chmod(directory, 0o700);
  const path = join(directory, "records.jsonl");
  await writeFile(path, text, { mode: 0o600 });
  const readers: AsyncIterableIterator<RunRecord>[] = [];
  t.after(async () => { await Promise.allSettled(readers.map(reader => reader.return!())); await rm(directory, { recursive: true, force: true }); });
  function subscribe(options: Partial<Parameters<typeof subscribeFileRecords<RunRecord>>[0]> = {}) {
    const reader = subscribeFileRecords<RunRecord>({ signal: new AbortController().signal, locate: async () => ({ path, validator: validator() }), ...options });
    readers.push(reader); return reader;
  }
  return { directory, path, subscribe };
}
function resources(t: TestContext) {
  const open = io.open, close = io.close, watch = io.watch;
  let opened = 0, closed = 0, watching = 0, unwatching = 0;
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => { const handle = await open(...args); opened++; return handle; });
  t.mock.method(io, "close", async (handle: FileHandle) => { await close(handle); closed++; });
  t.mock.method(io, "watch", ((...args: Parameters<typeof io.watch>) => {
    const watcher = Reflect.apply(watch, io, args) as FSWatcher; watching++;
    const original = watcher.close.bind(watcher);
    watcher.close = () => { unwatching++; return original(); };
    return watcher;
  }) as typeof io.watch);
  return () => ({ opened, closed, watching, unwatching });
}

test("watch is installed before first read, and append during replay is not missed", async t => {
  const f = await fixture(t, jsonl(start, log(2))), read = io.read, watch = io.watch;
  let watching = false, appended = false;
  t.mock.method(io, "watch", ((...args: Parameters<typeof io.watch>) => { watching = true; return Reflect.apply(watch, io, args); }) as typeof io.watch);
  t.mock.method(io, "read", async (...args: Parameters<typeof io.read>) => {
    assert(watching);
    if (!appended) { appended = true; await appendFile(f.path, jsonl(log(3), end(4))); }
    return read(...args);
  });
  const reader = f.subscribe();
  const records: RunRecord[] = [];
  for await (const record of reader) records.push(record);
  assert.deepEqual(records.map(record => record.sequence), [1, 2, 3, 4]);
});

test("cross-process append wakes a reader waiting at EOF", async t => {
  const f = await fixture(t), reader = f.subscribe();
  assert.equal((await reader.next()).value.sequence, 1);
  const pending = reader.next();
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", "import { appendFile } from 'node:fs/promises'; await appendFile(process.argv[1], process.argv[2]);", f.path, jsonl(log(2), end(3))]);
  assert.equal((await within(pending)).value.sequence, 2);
  assert.equal((await reader.next()).value.type, "job.end");
  assert.equal((await reader.next()).done, true);
});

test("byte framing preserves UTF-8 across read blocks and a multi-append partial line", async t => {
  const f = await fixture(t), read = io.read, reader = f.subscribe();
  t.mock.method(io, "read", (handle: FileHandle, buffer: Buffer, length: number, position: number) => read(handle, buffer, Math.min(7, length), position));
  await reader.next();
  const bytes = Buffer.from(jsonl(log(2, "中文🙂尾")));
  const split = bytes.indexOf(Buffer.from("🙂")) + 2;
  await appendFile(f.path, bytes.subarray(0, split));
  const pending = reader.next();
  let delivered = false; void pending.then(() => { delivered = true; });
  await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(delivered, false);
  await appendFile(f.path, bytes.subarray(split, bytes.length - 1));
  await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(delivered, false);
  await appendFile(f.path, "\n");
  assert.equal((await within(pending)).value.event, "中文🙂尾");
});

test("consumption reads bounded blocks; paused consumers neither read nor queue appended history", async t => {
  const f = await fixture(t, jsonl(start, ...Array.from({ length: 1500 }, (_, i) => log(i + 2, "x".repeat(200)))));
  const read = io.read; let bytes = 0, reads = 0;
  t.mock.method(io, "read", async (...args: Parameters<typeof io.read>) => { reads++; const result = await read(...args); bytes += result.bytesRead; return result; });
  const reader = f.subscribe(); await reader.next();
  assert(bytes <= 65536); const before = { bytes, reads };
  await appendFile(f.path, jsonl(...Array.from({ length: 100 }, (_, i) => log(i + 1502))));
  await new Promise(resolve => setTimeout(resolve, 30)); assert.deepEqual({ bytes, reads }, before);
  for (let i = 2; i <= 1601; i++) assert.equal((await reader.next()).value.sequence, i);
});

test("later invalid JSON is not inspected before ordinary prefix delivery", async t => {
  const f = await fixture(t, jsonl(start, log(2)) + "not-json\n"), reader = f.subscribe();
  assert.equal((await reader.next()).value.sequence, 1);
  assert.equal((await reader.next()).value.sequence, 2);
  await assert.rejects(reader.next(), code("INVALID_DATA"));
  assert.equal((await reader.next()).done, true);
});

for (const invalid of ["\n", "{bad}\n", jsonl({ ...log(2), extra: true }), jsonl({ ...log(2), sequence: 3 }), jsonl(log(2, "\ud800")), jsonl({ ...log(2), payload: 1e300 }).replace("1e+300", "1e400")]) {
  test(`invalid complete line is rejected before delivery: ${invalid.slice(0, 35)}`, async t => {
    const f = await fixture(t, jsonl(start) + invalid), reader = f.subscribe(); await reader.next();
    await assert.rejects(reader.next(), code("INVALID_DATA"));
  });
}
for (const text of ["", "{", "  "]) {
  test(`missing complete initial header uses caller prefix validation: ${JSON.stringify(text)}`, async t => {
    const f = await fixture(t, text); await assert.rejects(f.subscribe().next(), code("INVALID_DATA"));
  });
}
test("invalid UTF-8 is rejected rather than replaced", async t => {
  const f = await fixture(t); await appendFile(f.path, Buffer.from([0xff, 10]));
  const reader = f.subscribe(); await reader.next(); await assert.rejects(reader.next(), code("INVALID_DATA"));
});
for (const complete of [true, false]) {
  test(`caller line-size bound applies to ${complete ? "complete" : "partial"} lines`, async t => {
    const f = await fixture(t, jsonl(start) + jsonl(log(2, "x".repeat(500))).slice(0, complete ? undefined : -1));
    const reader = f.subscribe({ maxLineBytes: Buffer.byteLength(jsonl(start)) });
    await reader.next(); await assert.rejects(reader.next(), code("INVALID_DATA"));
  });
}
for (const suffix of ["\n", " ", "half", jsonl(log(3))]) {
  test(`job.end rejects any existing suffix before terminal delivery: ${JSON.stringify(suffix)}`, async t => {
    const f = await fixture(t, jsonl(start, end(2)) + suffix), reader = f.subscribe();
    await reader.next(); await assert.rejects(reader.next(), code("INVALID_DATA"));
  });
}
test("terminal suffix outside the read buffer is checked by file size", async t => {
  const f = await fixture(t, jsonl(start, end(2)) + "x".repeat(70000)), read = io.read;
  t.mock.method(io, "read", (handle: FileHandle, buffer: Buffer, length: number, position: number) => read(handle, buffer, Math.min(length, Buffer.byteLength(jsonl(start, end(2)))), position));
  const reader = f.subscribe(); await reader.next(); await assert.rejects(reader.next(), code("INVALID_DATA"));
});
test("valid terminal releases descriptor and watcher before job.end delivery and next is done", async t => {
  const f = await fixture(t, jsonl(start, end(2))), counts = resources(t), reader = f.subscribe();
  await reader.next(); assert.deepEqual(counts(), { opened: 1, closed: 0, watching: 1, unwatching: 0 });
  assert.equal((await reader.next()).value.type, "job.end");
  assert.deepEqual(counts(), { opened: 1, closed: 1, watching: 1, unwatching: 1 });
  assert.deepEqual(await reader.next(), { done: true, value: undefined });
});
test("ConversationRun terminal is ordinary data; the conversation continues", async t => {
  const base = { conversationId: "conversation1", at };
  const rows = [{ ...base, sequence: 1, type: "conversation.info" }, { ...base, sequence: 2, type: "turn.user", message: "one" },
    { ...base, sequence: 3, type: "turn.start", turnSequence: 2, instructions: "Synthetic system" },
    { ...base, sequence: 4, type: "turn.end", turnSequence: 2, status: "completed" }];
  const f = await fixture(t, jsonl(...rows));
  const reader = f.subscribe({ locate: async () => ({ path: f.path, validator: validator(false, true) }), maxLineBytes: 100_000_000 });
  for (let i = 1; i <= 4; i++) assert.equal((await reader.next()).value.sequence, i);
  const pending = reader.next(); await appendFile(f.path, jsonl({ ...base, sequence: 5, type: "turn.user", message: "two" }));
  assert.equal((await within(pending)).value.sequence, 5);
});
test("separate readers own separate JSON values and validator snapshots, preserving JSON negative zero", async t => {
  const special = { ...log(2), payload: { zero: "SIGNED_ZERO", nested: [{ value: 1 }], __proto__: null } };
  const f = await fixture(t, jsonl(start, special).replace('"SIGNED_ZERO"', "-0"));
  const state: ReturnType<typeof validator> = validator(); let captured: RunRecord | undefined;
  const first = f.subscribe({ locate: async () => ({ path: f.path, validator: { ...state, observe(row) { state.observe(row); captured = row; } } }) });
  const second = f.subscribe(); await first.next(); await second.next();
  const a = (await first.next()).value, b = (await second.next()).value;
  const capturedData = (captured as Extract<RunRecord, { type: "job.log" }>).payload as { zero: number; nested: { value: number }[] };
  assert(Object.is(a.payload.zero, -0)); assert(Object.is(b.payload.zero, -0)); assert(Object.is(capturedData.zero, -0));
  a.payload.nested[0].value = 999; assert.equal(b.payload.nested[0].value, 1); assert.equal(capturedData.nested[0].value, 1);
  assert.equal(Object.getPrototypeOf(capturedData), null);
  await first.return!(); const pending = second.next(); await appendFile(f.path, jsonl(log(3)));
  assert.equal((await within(pending)).value.sequence, 3);
});

for (const action of ["abort", "return", "throw"]) {
  test(`${action} interrupts pending next and releases this observer only`, async t => {
    const f = await fixture(t), counts = resources(t), controller = new AbortController();
    const reader = f.subscribe({ signal: controller.signal }); await reader.next();
    const pending = reader.next(); await new Promise(resolve => setTimeout(resolve, 10));
    if (action === "abort") controller.abort();
    else if (action === "return") await within(reader.return!());
    else { const cause = new Error("caller"); await assert.rejects(within(reader.throw!(cause)), candidate => candidate === cause); }
    assert.equal((await within(pending)).done, true);
    assert.deepEqual(counts(), { opened: 1, closed: 1, watching: 1, unwatching: 1 });
    await appendFile(f.path, jsonl(log(2))); assert((await readFile(f.path, "utf8")).includes('"sequence":2'));
  });
}
test("no iteration, early return, and pre-aborted signal perform zero IO", async t => {
  const f = await fixture(t), counts = resources(t); let located = 0;
  const locate = async () => { located++; return { path: f.path, validator: validator() }; };
  f.subscribe({ locate }); const early = f.subscribe({ locate }); await early.return!();
  assert.equal((await early.next()).done, true);
  const controller = new AbortController(); controller.abort();
  assert.equal((await f.subscribe({ locate, signal: controller.signal }).next()).done, true);
  assert.equal(located, 0); assert.deepEqual(counts(), { opened: 0, closed: 0, watching: 0, unwatching: 0 });
});
test("Conversation subscription accepts only signal and rejects getters/proxies/extra options before IO", async t => {
  const f = await fixture(t), counts = resources(t), signal = new AbortController().signal;
  let invoked = 0, located = 0;
  const trap = () => { invoked++; throw new Error("must not invoke caller code"); };
  const inputs = [
    new Proxy({ signal }, { get: trap, ownKeys: trap, getPrototypeOf: trap }),
    Object.defineProperty({}, "signal", { enumerable: true, get: trap }),
    Object.defineProperty({ signal }, "extra", { enumerable: true, get: trap }),
    { signal, extra: trap }, { signal, status: "idle" }, { signal, [Symbol("extra")]: true },
  ];
  const locate = async () => { located++; return f.path; };
  for (const input of inputs) {
    const reader = conversationSubscription("conversation1", input as { signal: AbortSignal }, 1, locate);
    try { await assert.rejects(reader.next(), code("INVALID_ARGUMENT")); }
    finally { await reader.return!(); }
  }
  for (const count of [0, 2]) {
    const reader = conversationSubscription("conversation1", { signal }, count, locate);
    try { await assert.rejects(reader.next(), code("INVALID_ARGUMENT")); }
    finally { await reader.return!(); }
  }
  assert.equal(invoked, 0); assert.equal(located, 0);
  assert.deepEqual(counts(), { opened: 0, closed: 0, watching: 0, unwatching: 0 });
});

test("read-only Conversation handle replays only records, waits at EOF, and never prepares execution", async t => {
  const f = await fixture(t), folder = join(f.directory, "conversations"), conversationId = "conversation1";
  await mkdir(folder, { mode: 0o700 });
  const path = join(folder, `${conversationId}.jsonl`), base = { conversationId, at };
  const rows = [{ ...base, sequence: 1, type: "conversation.info" },
    { ...base, sequence: 2, type: "turn.user", message: "Synthetic pending input" }];
  await writeFile(path, jsonl(...rows), { mode: 0o600 });
  const runner = createConversationRunner({ recordDirectory: f.directory, instructions: "Synthetic", tools: [], services: {},
    chatService: { description: "Unavailable in a read-only test", async createClient() { return assert.fail("Unexpected Chat construction"); } },
  });
  const handle = await runner.getConversation({ conversationId }); assert(handle);
  const reader = handle.subscribeRecords({ signal: new AbortController().signal })[Symbol.asyncIterator]();
  try {
    for (const row of rows) assert.deepEqual(await reader.next(), { done: false, value: row });
    const pending = reader.next(); let delivered = false;
    void pending.then(() => { delivered = true; });
    await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(delivered, false);
    const appended = { ...base, sequence: 3, type: "turn.user", message: "Later synthetic input" };
    await appendFile(path, jsonl(appended));
    assert.deepEqual(await within(pending), { done: false, value: appended });
    const waiting = reader.next(); await within(reader.return!()); assert.equal((await within(waiting)).done, true);
    assert.equal(await readFile(path, "utf8"), jsonl(...rows, appended));
    assert.deepEqual((await readdir(f.directory)).sort(), ["conversations", "records.jsonl"]);
  } finally { await reader.return!(); }
});

test("native signal brand rejects duck types, proxies, and synthetic abort events do not cancel", async t => {
  const f = await fixture(t);
  for (const signal of [{ aborted: false }, new Proxy(new AbortController().signal, {})]) {
    await assert.rejects(f.subscribe({ signal: signal as AbortSignal }).next(), code("INVALID_ARGUMENT"));
  }
  const controller = new AbortController(), reader = f.subscribe({ signal: controller.signal }); await reader.next();
  controller.signal.dispatchEvent(new Event("abort"));
  const pending = reader.next(); await appendFile(f.path, jsonl(log(2)));
  assert.equal((await within(pending)).value.sequence, 2);
});
test("concurrent next calls serialize and return cancels queued and pending next calls", async t => {
  const f = await fixture(t, jsonl(start, log(2))), reader = f.subscribe();
  assert.deepEqual((await Promise.all([reader.next(), reader.next()])).map(result => result.value.sequence), [1, 2]);
  const pending = [reader.next(), reader.next(), reader.next()]; await within(reader.return!());
  assert((await within(Promise.all(pending))).every(result => result.done));
});
for (const action of ["abort", "return"]) for (const stage of ["locate", "stat", "open", "read"]) {
  test(`${action} during pending ${stage} cancels promptly and closes late resources`, async t => {
    const f = await fixture(t), gate = deferred(), entered = deferred(), counts = resources(t);
    let locate = async () => ({ path: f.path, validator: validator() });
    if (stage === "locate") locate = async () => { entered.resolve(); await gate.promise; return { path: f.path, validator: validator() }; };
    if (stage === "stat") { const original = io.lstat; t.mock.method(io, "lstat", async (...args: Parameters<typeof io.lstat>) => { entered.resolve(); await gate.promise; return original(...args); }); }
    if (stage === "open") { const original = io.open; t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => { entered.resolve(); await gate.promise; return original(...args); }); }
    if (stage === "read") { const original = io.read; t.mock.method(io, "read", async (...args: Parameters<typeof io.read>) => { entered.resolve(); await gate.promise; return original(...args); }); }
    const controller = new AbortController(), reader = f.subscribe({ locate, signal: controller.signal }), pending = reader.next(); await within(entered.promise);
    if (action === "abort") controller.abort(); else await within(reader.return!());
    assert.equal((await within(pending)).done, true);
    gate.resolve();
    // A delayed open can still report 0 === 0 before its FileHandle arrives.
    if (stage === "open") await until(() => counts().opened > 0);
    await until(() => counts().opened === counts().closed);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(counts().opened, counts().closed); assert.equal(counts().watching, counts().unwatching);
  });
}
for (const mutation of ["replace", "delete", "mode", "hardlink", "symlink", "truncate"]) {
  test(`file ${mutation} while waiting is IO_FAILED, never follows a replacement`, async t => {
    const f = await fixture(t), reader = f.subscribe(); await reader.next();
    const pending = reader.next();
    // Attach the rejection handler before mutating the watched directory.
    const rejected = assert.rejects(within(pending), code("IO_FAILED"));
    if (mutation === "replace") { const replacement = join(f.directory, "new"); await writeFile(replacement, jsonl(start, log(2)), { mode: 0o600 }); await rename(replacement, f.path); }
    if (mutation === "delete") await unlink(f.path);
    if (mutation === "mode") await chmod(f.path, 0o644);
    if (mutation === "hardlink") await link(f.path, join(f.directory, "linked"));
    if (mutation === "symlink") { await rename(f.path, join(f.directory, "old")); await symlink(join(f.directory, "old"), f.path); }
    if (mutation === "truncate") await truncate(f.path, 0);
    await rejected;
  });
}
test("buffered prefix cannot hide truncation/replacement while a consumer is paused", async t => {
  const f = await fixture(t, jsonl(start, log(2))), reader = f.subscribe(); await reader.next();
  await truncate(f.path, Buffer.byteLength(jsonl(start)));
  await assert.rejects(reader.next(), code("IO_FAILED"));
});
for (const owner of ["reader", "Conversation"] as const) for (const mutation of ["file", "parent"] as const) {
  test(`${owner} without discovery pins captures its first reader identity after locator ${mutation} replacement`, async t => {
    const conversationId = "conversation1", base = { conversationId, at };
    const rows = owner === "reader" ? jsonl(start, log(2, "REPLACEMENT"), end(3))
      : jsonl({ ...base, sequence: 1, type: "conversation.info" }, { ...base, sequence: 2, type: "turn.user", message: "REPLACEMENT" });
    const f = await fixture(t), replacement = join(f.directory, "replacement");
    await writeFile(replacement, rows, { mode: 0o600 });
    const locate = async () => {
      if (mutation === "file") await rename(replacement, f.path);
      else {
        const moved = f.directory + ".original";
        t.after(() => rm(moved, { recursive: true, force: true }));
        await rename(f.directory, moved); await mkdir(f.directory, { mode: 0o700 });
        await rename(join(moved, basename(replacement)), f.path);
      }
      return f.path;
    };
    const controller = new AbortController();
    const reader = owner === "reader" ? f.subscribe({ locate: async () => ({ path: await locate(), validator: validator() }) })
      : conversationSubscription(conversationId, { signal: controller.signal }, 1, locate);
    try {
      assert.equal((await reader.next()).value.type, owner === "reader" ? "job.start" : "conversation.info");
      const replacement = (await reader.next()).value;
      assert.equal("event" in replacement ? replacement.event : replacement.message, "REPLACEMENT");
      if (owner === "reader") {
        assert.equal((await reader.next()).value.type, "job.end"); assert.equal((await reader.next()).done, true);
      }
    } finally { await reader.return!(); controller.abort(); }
  });
}

test("replacement after metadata capture but before open is rejected", async t => {
  const f = await fixture(t), open = io.open;
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    const replacement = join(f.directory, "replacement"); await writeFile(replacement, jsonl(start, log(2)), { mode: 0o600 }); await rename(replacement, f.path);
    return open(...args);
  });
  await assert.rejects(f.subscribe().next(), code("IO_FAILED"));
});
for (const stage of ["read", "stat", "watch", "watch-close-event"]) {
  test(`IO ${stage} failure is reported with cleanup`, async t => {
    const f = await fixture(t), counts = resources(t), reader = f.subscribe();
    let watcher: EventEmitter | undefined;
    if (stage.startsWith("watch")) {
      t.mock.method(io, "watch", (() => {
        watcher = new EventEmitter(); Object.assign(watcher, { close() {} }); return watcher as FSWatcher;
      }) as typeof io.watch);
    }
    await reader.next();
    if (stage === "read") { t.mock.method(io, "read", async () => { throw new Error("read failed"); }); await appendFile(f.path, jsonl(log(2))); }
    if (stage === "stat") t.mock.method(io, "stat", async () => { throw new Error("stat failed"); });
    if (stage === "watch") watcher!.emit("error", new Error("watch failed"));
    if (stage === "watch-close-event") watcher!.emit("close");
    await assert.rejects(reader.next(), code("IO_FAILED")); assert.equal(counts().opened, counts().closed);
  });
}
test("primary validation and cleanup errors are both preserved", async t => {
  const f = await fixture(t, jsonl(start) + "bad\n"), close = io.close, reader = f.subscribe(); await reader.next();
  t.mock.method(io, "close", async (handle: FileHandle) => { await close(handle); throw new Error("close failure"); });
  await assert.rejects(reader.next(), cause => {
    assert(cause instanceof AggregateError); assert(code("INVALID_DATA")(cause.errors[0])); assert(code("IO_FAILED")(cause.errors[1])); return true;
  });
});
test("watch acquisition cancellation closes a re-entrantly acquired watcher", async t => {
  const f = await fixture(t), controller = new AbortController(); let closed = 0;
  t.mock.method(io, "watch", (() => {
    controller.abort();
    return Object.assign(new EventEmitter(), { close() { closed++; } }) as FSWatcher;
  }) as typeof io.watch);
  assert.equal((await within(f.subscribe({ signal: controller.signal }).next())).done, true);
  assert.equal(closed, 1);
});
test("terminal cleanup error is not aggregated twice with itself", async t => {
  const f = await fixture(t, jsonl(start, end(2))), close = io.close, reader = f.subscribe(); await reader.next();
  t.mock.method(io, "close", async (handle: FileHandle) => { await close(handle); throw new Error("close failed"); });
  await assert.rejects(reader.next(), code("IO_FAILED"));
});
test("coalesced notifications during the final EOF stat cannot lose an append", async t => {
  const f = await fixture(t), stat = io.stat; let notify!: () => void;
  t.mock.method(io, "watch", ((...args: Parameters<typeof io.watch>) => {
    notify = () => { Reflect.apply(args.at(-1) as (...args: unknown[]) => void, undefined, ["change", null]); };
    return Object.assign(new EventEmitter(), { close() {} }) as FSWatcher;
  }) as typeof io.watch);
  const reader = f.subscribe(); await reader.next(); let stats = 0;
  t.mock.method(io, "stat", async (handle: FileHandle) => {
    const result = await stat(handle);
    if (++stats === 2) { await appendFile(f.path, jsonl(log(2), log(3))); for (let i = 0; i < 1000; i++) notify(); }
    return result;
  });
  assert.equal((await within(reader.next())).value.sequence, 2);
  assert.equal((await within(reader.next())).value.sequence, 3);
});
test("metadata shrink before first read cannot silently skip an observed historical prefix", async t => {
  const f = await fixture(t, jsonl(start, log(2))), open = io.open;
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    await truncate(f.path, Buffer.byteLength(jsonl(start))); return open(...args);
  });
  await assert.rejects(f.subscribe().next(), code("IO_FAILED"));
});
test("replacement during descriptor stat is checked against the final named path", async t => {
  const f = await fixture(t), stat = io.stat; let replace = false;
  const reader = f.subscribe(); await reader.next(); replace = true;
  t.mock.method(io, "stat", async (handle: FileHandle) => {
    const result = await stat(handle);
    if (replace) {
      replace = false; const replacement = join(f.directory, "replacement");
      await writeFile(replacement, jsonl(start, log(2)), { mode: 0o600 }); await rename(replacement, f.path);
    }
    return result;
  });
  await assert.rejects(reader.next(), code("IO_FAILED"));
});
test("owner metadata is checked on both named path and descriptor", async t => {
  const f = await fixture(t), stat = io.stat;
  t.mock.method(io, "stat", async (handle: FileHandle) => { const result = await stat(handle); result.uid++; return result; });
  await assert.rejects(f.subscribe().next(), code("IO_FAILED"));
});
test("read returning unexpected EOF is an IO failure rather than an endless wait", async t => {
  const f = await fixture(t);
  t.mock.method(io, "read", async (_handle: FileHandle, buffer: Buffer) => ({ bytesRead: 0, buffer }));
  await assert.rejects(f.subscribe().next(), code("IO_FAILED"));
});
test("cold NOT_FOUND from locate is preserved through iteration", async t => {
  const f = await fixture(t); await assert.rejects(f.subscribe({ locate: async () => { throw error("NOT_FOUND", "test.locate"); } }).next(), code("NOT_FOUND"));
});
