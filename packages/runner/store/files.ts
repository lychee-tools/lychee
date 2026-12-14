import { constants, watch, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { RunnerError, error, withCleanup } from "../errors.ts";

/** Supported raw JSONL line size, excluding LF (RECORDS.md). */
export const maxRecordLineBytes = 100_000_000;

/** Internal IO seam for fault-injection tests; not part of the public SDK. */
export const io = {
  open: fs.open, mkdir: fs.mkdir, lstat: fs.lstat, realpath: fs.realpath,
  readdir: fs.readdir, rename: fs.rename, unlink: fs.unlink,
  write: (handle: FileHandle, bytes: Buffer) => handle.write(bytes, 0, bytes.length, null),
  sync: (handle: FileHandle) => handle.sync(),
  truncate: (handle: FileHandle, size: number) => handle.truncate(size),
  stat: (handle: FileHandle) => handle.stat(),
  read: (handle: FileHandle, buffer: Buffer, length: number, position: number) => handle.read(buffer, 0, length, position),
  watch,
  close: (handle: FileHandle) => handle.close(),
};
export function hasCode(cause: unknown, code: string): boolean {
  return !!cause && typeof cause === "object" && "code" in cause && cause.code === code;
}
/** Internal shared metadata policy, also applied to subscription descriptors and named paths. */
export function privateStat(stat: Stats, directory: boolean): void {
  if (!(directory ? stat.isDirectory() : stat.isFile()) || (stat.mode & 0o777) !== (directory ? 0o700 : 0o600)
    || (typeof process.getuid === "function" && stat.uid !== process.getuid()) || (!directory && stat.nlink !== 1)) {
    throw error("IO_FAILED", "permissions");
  }
}
export async function syncDirectory(path: string): Promise<void> {
  const handle = await io.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await io.sync(handle); } finally { await io.close(handle); }
}
export async function rootDirectory(path: string, create: boolean): Promise<string | null> {
  try {
    if (create) {
      const first = await io.mkdir(path, { recursive: true, mode: 0o700 });
      if (first) {
        const stop = await io.realpath(dirname(first));
        let current = await io.realpath(path);
        for (;;) {
          await syncDirectory(current);
          if (current === stop) break;
          current = dirname(current);
        }
      }
    }
    let canonical: string;
    try { canonical = await io.realpath(path); }
    catch (cause) { if (!create && hasCode(cause, "ENOENT")) return null; throw cause; }
    privateStat(await io.lstat(canonical), true);
    return canonical;
  } catch (cause) { throw cause instanceof RunnerError ? cause : error("IO_FAILED", "directory", cause); }
}
/** Managed descendants are real private directories. Only the explicitly supplied root permits aliases. */
export async function childDirectory(parent: string, name: string, create = false): Promise<string | null> {
  const path = join(parent, name);
  try {
    if (create) {
      try { await io.mkdir(path, { mode: 0o700 }); await syncDirectory(parent); }
      catch (cause) { if (!hasCode(cause, "EEXIST")) throw cause; }
    }
    let stat;
    try { stat = await io.lstat(path); }
    catch (cause) { if (!create && hasCode(cause, "ENOENT")) return null; throw cause; }
    privateStat(stat, true);
    if (await io.realpath(path) !== resolve(path)) throw error("IO_FAILED", "directory");
    return path;
  } catch (cause) { throw cause instanceof RunnerError ? cause : error("IO_FAILED", "directory", cause); }
}
/** Check published-file metadata without following links, opening FIFOs, or reading payloads. */
export async function checkRecordFile(path: string): Promise<void> { await recordFileStat(path); }
/** Capture identity before opening: a later open must never silently bind a replacement inode. */
export async function recordFileStat(path: string): Promise<Stats> {
  try { const stat = await io.lstat(path); privateStat(stat, false); return stat; }
  catch (cause) { throw cause instanceof RunnerError ? cause : error("IO_FAILED", "stat", cause); }
}
export function sameFile(left: Pick<Stats, "dev" | "ino">, right: Pick<Stats, "dev" | "ino">): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}
export async function openPrivate(path: string, flags: number): Promise<FileHandle> {
  const handle = await io.open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try { privateStat(await io.stat(handle), false); return handle; }
  catch (cause) {
    try { await io.close(handle); }
    catch (cleanup) { throw new AggregateError([cause, cleanup], "File verification and cleanup both failed.", { cause }); }
    throw cause;
  }
}
export async function writeBytes(handle: FileHandle, bytes: Buffer): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await io.write(handle, bytes.subarray(offset));
    if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > bytes.length - offset) throw new Error("Invalid write length");
    offset += bytesWritten;
  }
  await io.sync(handle);
}
type FileLine = { text: string; endOffset: number } | { partial: true };
type ScanHooks = { beforeRead?(): Promise<void>; verify(): Promise<void>; beforePartial?(): Promise<void> };

/** Frame a fixed byte prefix on one open descriptor. The caller owns identity checks and cleanup. */
export async function* prefixLines(handle: FileHandle, size: number, maxLineBytes: number, hooks?: ScanHooks): AsyncGenerator<FileLine> {
  let offset = 0, parts: Buffer[] = [], length = 0;
  const buffer = Buffer.alloc(64 * 1024), decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  while (offset < size) {
    if (hooks?.beforeRead) await hooks.beforeRead();
    const requested = Math.min(buffer.length, size - offset);
    const { bytesRead } = await io.read(handle, buffer, requested, offset);
    if (hooks) await hooks.verify();
    if (!bytesRead) throw error("INVALID_DATA", "read");
    if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > requested) throw error("IO_FAILED", "read");
    offset += bytesRead;
    let start = 0;
    for (let i = 0; i < bytesRead; i++) {
      if (buffer[i] !== 10) continue;
      length += i - start;
      if (length > maxLineBytes) throw error("INVALID_DATA", "record_size");
      parts.push(Buffer.from(buffer.subarray(start, i)));
      let text: string;
      try { text = decoder.decode(Buffer.concat(parts, length)); }
      catch (cause) { throw error("INVALID_DATA", "decode", cause); }
      yield { text, endOffset: offset - bytesRead + i + 1 };
      if (hooks) await hooks.verify(); // A paused raw consumer must not resume from a replaced prefix.
      parts = []; length = 0; start = i + 1;
    }
    if (start < bytesRead) {
      length += bytesRead - start;
      if (length > maxLineBytes) throw error("INVALID_DATA", "record_size");
      parts.push(Buffer.from(buffer.subarray(start, bytesRead)));
    }
  }
  if (length) {
    if (hooks?.beforePartial) await hooks.beforePartial();
    yield { partial: true };
  }
}

/** Internal scan control runs before IO, between blocks and on each line's resume.
 * Its failures pass through unchanged; IO/identity failures retain the usual classification.
 * Cleanup never calls control: cancellation must still close the fd and preserve cleanup failures.
 */
export async function* lines(path: string, maxLineBytes = Infinity,
  checkpoint?: () => void | Promise<void>): AsyncGenerator<FileLine> {
  let handle: FileHandle | undefined, identity: Stats, parentIdentity: Stats;
  let canonicalParent = "", minimumSize = 0, failed = false, primary: unknown, checkpointFailed = false;
  const parent = dirname(path);
  async function controlled(): Promise<void> {
    try { await checkpoint!(); }
    catch (cause) { checkpointFailed = true; throw cause; }
  }
  async function checkedNamed(): Promise<Stats> {
    try {
      const directory = await io.lstat(parent); privateStat(directory, true);
      // The caller may supply an explicit root alias (including the OS temp alias).
      // Pin its original resolution, while the immediate managed parent must be real.
      if (!sameFile(directory, parentIdentity) || await io.realpath(parent) !== canonicalParent) throw error("IO_FAILED", "identity");
      const named = await recordFileStat(path);
      if (!sameFile(named, identity) || named.size < minimumSize) throw error("IO_FAILED", "identity");
      return named;
    } catch (cause) { throw RunnerError.is(cause) ? cause : error("IO_FAILED", "identity", cause); }
  }
  async function checkedDescriptor(): Promise<Stats> {
    try {
      const opened = await io.stat(handle!); privateStat(opened, false);
      const named = await checkedNamed();
      if (!sameFile(opened, identity) || opened.size < minimumSize) throw error("IO_FAILED", "identity");
      minimumSize = Math.max(minimumSize, opened.size, named.size);
      return opened;
    } catch (cause) { throw RunnerError.is(cause) ? cause : error("IO_FAILED", "identity", cause); }
  }
  async function finish(): Promise<void> {
    let checkAfterClose = !failed;
    try {
      await withCleanup(async () => {
        if (failed) return; // The read already failed: identity checks cannot make it publishable.
        try { await checkedDescriptor(); }
        catch (cause) { checkAfterClose = false; throw cause; }
      }, () => withCleanup(async () => {
        try { await io.close(handle!); }
        catch (cause) { throw error("IO_FAILED", "close", cause); }
      }, async () => {
        // Covers normal completion and return(), including replacement during close.
        if (checkAfterClose) await checkedNamed();
      }));
    } catch (cleanup) {
      throw failed ? new AggregateError([primary, cleanup], "Reading and resource cleanup both failed.", { cause: primary }) : cleanup;
    }
  }
  try {
    if (checkpoint) await controlled();
    parentIdentity = await io.lstat(parent); privateStat(parentIdentity, true);
    canonicalParent = await io.realpath(parent);
    identity = await recordFileStat(path); minimumSize = identity.size;
    handle = await openPrivate(path, constants.O_RDONLY);
    // Snapshot the opened descriptor's initial size, never the growing named size.
    const size = (await checkedDescriptor()).size;
    const verify = async () => { if (checkpoint) await controlled(); await checkedDescriptor(); };
    yield* prefixLines(handle, size, maxLineBytes, {
      beforeRead: checkpoint ? controlled : undefined,
      verify,
      beforePartial: checkpoint ? verify : undefined,
    });
  } catch (cause) {
    failed = true;
    primary = checkpointFailed || RunnerError.is(cause) || cause instanceof AggregateError ? cause : error("IO_FAILED", "read", cause);
    throw primary;
  } finally { if (handle) await finish(); }
}
