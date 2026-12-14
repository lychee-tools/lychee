/** Demand-driven JSONL replay/tail. Watch events are coalesced hints, never record queues. */
import { constants, type FSWatcher, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { captureSignal, isAborted, listenAbort } from "../signal.ts";
import { error, RunnerError } from "../errors.ts";
import { copyJson } from "../value.ts";
import { io, openPrivate, privateStat, recordFileStat, sameFile } from "./files.ts";

interface FileRecordOptions {
  signal: AbortSignal;
  locate(): Promise<{
    path: string;
    /** Preserve identities already captured by discovery; otherwise setup captures them. */
    identity?: Stats;
    parentIdentity?: Stats;
    validator: {
      observe(record: unknown): void;
      validatePrefix(): void;
      isTerminal(): boolean;
    };
  }>;
  maxLineBytes?: number;
}
const cancelled = Symbol("subscription.cancelled");
const done = (): IteratorReturnResult<undefined> => ({ done: true, value: undefined });
const blockBytes = 64 * 1024;

/** Internal only: owners supply location/stream semantics; observation never acquires execution. */
export function subscribeFileRecords<Record>(options: FileRecordOptions): AsyncIterableIterator<Record> {
  let signal: AbortSignal | undefined, fault: unknown, failed = false;
  try { signal = captureSignal(options.signal, "subscription.signal"); }
  catch (cause) { fault = cause; failed = true; }
  const maxLineBytes = options.maxLineBytes ?? Infinity;
  if (!(maxLineBytes === Infinity || Number.isSafeInteger(maxLineBytes) && maxLineBytes >= 0)) {
    fault = error("INVALID_ARGUMENT", "subscription.record_size"); failed = true;
  }
  let stopped = false, finished = false, started = false;
  let path = "", parent = "", identity: Stats, parentIdentity: Stats, observedSize = 0;
  let validator: Awaited<ReturnType<FileRecordOptions["locate"]>>["validator"];
  let handle: FileHandle | undefined, watcher: FSWatcher | undefined;
  let removeAbort = () => {}, wake: (() => void) | undefined;
  let dirty = true, cleanupPromise: Promise<void> | undefined;
  const interrupted = new Set<() => void>();
  function interrupt() { for (const notify of interrupted) notify(); interrupted.clear(); }
  let tail = Promise.resolve(), yieldedAt = performance.now();
  // At most one bounded read block plus the current (caller-bounded) line is retained.
  let buffer = Buffer.alloc(0), cursor = 0, offset = 0, lineEnd = 0, lineLength = 0;
  let parts: Buffer[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  function notify() { dirty = true; wake?.(); wake = undefined; }
  function active() {
    if (failed) throw fault;
    if (stopped) throw cancelled;
  }
  /** Race every IO/setup await, not just the wait for the next watch notification. */
  async function wait<T>(operation: Promise<T>): Promise<T> {
    let interruptWait!: () => void;
    const cancellation = new Promise<never>((_, reject) => {
      interruptWait = () => { try { active(); } catch (cause) { reject(cause); return; } reject(cancelled); };
    });
    interrupted.add(interruptWait);
    if (stopped || failed) interruptWait();
    try { return await Promise.race([operation, cancellation]); }
    finally { interrupted.delete(interruptWait); }
  }
  function cleanup(): Promise<void> {
    if (cleanupPromise) return cleanupPromise;
    // Detach synchronously: watcher close/error callbacks cannot re-enter shutdown.
    removeAbort(); removeAbort = () => {};
    const closingWatcher = watcher, closingHandle = handle;
    watcher = undefined; handle = undefined;
    buffer = Buffer.alloc(0); parts = []; lineLength = 0; cursor = 0;
    const failures: unknown[] = [];
    try { closingWatcher?.close(); } catch (cause) { failures.push(error("IO_FAILED", "subscription.watch_close", cause)); }
    cleanupPromise = (async () => {
      if (closingHandle) {
        try { await io.close(closingHandle); }
        catch (cause) { failures.push(error("IO_FAILED", "subscription.close", cause)); }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, "Subscription resource cleanup failed.", { cause: failures[0] });
    })();
    return cleanupPromise;
  }
  function stop() {
    stopped = true; interrupt(); notify();
    // Abort has no Promise result. next()/return() still observe a cleanup failure.
    void cleanup().catch(() => {});
  }
  function watchFailed(cause: unknown) {
    if (stopped || finished || cleanupPromise || failed) return;
    failed = true; fault = error("IO_FAILED", "subscription.watch", cause);
    interrupt(); notify(); void cleanup().catch(() => {});
  }
  async function setup() {
    started = true;
    if (isAborted(signal!)) { stop(); active(); }
    removeAbort = listenAbort(signal!, stop);
    if (stopped) { removeAbort(); active(); }
    const located = await wait(options.locate());
    active(); path = located.path; validator = located.validator; parent = dirname(path);
    const named = await wait(recordFileStat(path));
    identity = located.identity ?? named; observedSize = Math.max(identity.size, named.size);
    if (!sameFile(identity, named) || named.size < identity.size) throw error("IO_FAILED", "subscription.identity");
    const directory = await wait(io.lstat(parent)); privateStat(directory, true);
    parentIdentity = located.parentIdentity ?? directory;
    if (!sameFile(parentIdentity, directory) || await wait(io.realpath(parent)) !== resolve(parent)) throw error("IO_FAILED", "subscription.path");
    active();
    // Parent watch survives unlink/rename of the file and sees atomic recovery replacement.
    const installed = io.watch(parent, notify);
    // Test seams may cancel re-entrantly while acquiring a resource, before assignment.
    if (stopped || failed || finished) { installed.close(); active(); }
    watcher = installed;
    installed.on("error", watchFailed);
    installed.on("close", () => { if (watcher) watchFailed(new Error("Watcher closed unexpectedly")); });
    active();
    // A cancelled open may finish after return(): give late descriptors an explicit owner.
    const opening = openPrivate(path, constants.O_RDONLY).then(async opened => {
      if (stopped || failed || finished) { await io.close(opened); throw cancelled; }
      handle = opened; return opened;
    });
    await wait(opening);
    await metadata();
  }
  /** Check fd AND named identity on every consumption step, even with buffered records. */
  async function metadata(): Promise<number> {
    active();
    const directory = await wait(io.lstat(parent));
    privateStat(directory, true);
    if (!sameFile(directory, parentIdentity) || await wait(io.realpath(parent)) !== resolve(parent)) {
      throw error("IO_FAILED", "subscription.path");
    }
    const opened = await wait(io.stat(handle!)), named = await wait(recordFileStat(path));
    privateStat(opened, false);
    if (!sameFile(identity, named) || !sameFile(identity, opened)
      || named.size < Math.max(offset, observedSize) || opened.size < Math.max(offset, observedSize)) throw error("IO_FAILED", "subscription.identity");
    // Concurrent append between stats is valid; neither observation may lose an already
    // observed prefix, including history still on disk under consumer backpressure.
    observedSize = Math.max(named.size, opened.size);
    return observedSize;
  }
  function addPart(part: Buffer) {
    lineLength += part.length;
    if (lineLength > maxLineBytes) throw error("INVALID_DATA", "subscription.record_size");
    if (part.length) parts.push(Buffer.from(part));
  }
  function decodeRecord(): { value: Record; observed: unknown } {
    let text: string;
    try { text = decoder.decode(Buffer.concat(parts, lineLength)); }
    catch (cause) { throw error("INVALID_DATA", "subscription.decode", cause); }
    parts = []; lineLength = 0;
    try {
      const value: unknown = JSON.parse(text);
      // Reuse the bounded, prototype-free JSON capture, preserving signed zero. Never
      // stringify/reparse a delivery copy: that would change the meaning of JSON -0.
      const observed = copyJson(value, "INVALID_DATA", "subscription.record");
      return { value: value as Record, observed };
    } catch (cause) { throw RunnerError.is(cause) ? cause : error("INVALID_DATA", "subscription.record", cause); }
  }
  async function advance(): Promise<IteratorResult<Record>> {
    if (finished) return done();
    try {
      active();
      if (!started) await setup();
      active();
      let size = await metadata();
      for (;;) {
        active();
        if (performance.now() - yieldedAt >= 8) {
          await wait(setImmediate()); active(); yieldedAt = performance.now();
          size = await metadata(); // A yield cannot hide replacement of buffered history.
        }
        if (cursor < buffer.length) {
          const newline = buffer.indexOf(10, cursor);
          if (newline !== -1) {
            addPart(buffer.subarray(cursor, newline)); cursor = newline + 1;
            lineEnd = offset - buffer.length + cursor;
            const { value, observed } = decodeRecord();
            validator.observe(observed);
            if (validator.isTerminal()) {
              // No ordinary historical line pre-scans later records. Only a whole-file
              // terminal requires this observation-point suffix/identity barrier.
              size = await metadata();
              if (cursor < buffer.length || size !== lineEnd) throw error("INVALID_DATA", "subscription.terminal_suffix");
              await cleanup(); active(); finished = true;
            }
            active(); return { done: false, value };
          }
          addPart(buffer.subarray(cursor)); cursor = buffer.length;
        }
        if (offset < size) {
          const next = Buffer.allocUnsafe(Math.min(blockBytes, size - offset));
          const { bytesRead } = await wait(io.read(handle!, next, next.length, offset));
          active();
          if (!Number.isSafeInteger(bytesRead) || bytesRead <= 0 || bytesRead > next.length) throw error("IO_FAILED", "subscription.read");
          offset += bytesRead; buffer = next.subarray(0, bytesRead); cursor = 0;
          size = await metadata();
          continue;
        }
        // Clear before the stat: an append during this stat/read transition remains dirty.
        dirty = false;
        size = await metadata();
        if (offset < size) continue;
        validator.validatePrefix();
        if (dirty) continue;
        await wait(new Promise<void>(resolve => { wake = resolve; }));
        size = await metadata();
      }
    } catch (cause) {
      finished = true;
      const primary = cause === cancelled ? undefined : RunnerError.is(cause) || cause instanceof AggregateError
        ? cause : error("IO_FAILED", "subscription.read", cause);
      try { await cleanup(); }
      catch (cleanupFailure) {
        if (primary === cleanupFailure) throw cleanupFailure;
        if (primary !== undefined) throw new AggregateError([primary, cleanupFailure], "Reading the subscription and cleaning up both failed.", { cause: primary });
        throw cleanupFailure;
      }
      if (primary !== undefined) throw primary;
      return done();
    }
  }
  return {
    [Symbol.asyncIterator]() { return this; },
    next() { const result = tail.then(advance); tail = result.then(() => {}, () => {}); return result; },
    async return() { stop(); finished = true; await cleanup(); return done(); },
    async throw(cause) {
      stop(); finished = true;
      try { await cleanup(); }
      catch (cleanupFailure) { throw new AggregateError([cause, cleanupFailure], "Closing the subscription and cleaning up both failed.", { cause }); }
      throw cause;
    },
  };
}
