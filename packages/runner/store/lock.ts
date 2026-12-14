/** Private named flock leases for process ownership. */
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { flock } from "fs-ext";
import { childDirectory, hasCode, io, openPrivate, rootDirectory, syncDirectory } from "./files.ts";
import { RunnerError, error } from "../errors.ts";

export type LockLease = { check(): Promise<void>; release(): Promise<void> };
export async function acquireNamedLock(root: string, name: string, phase: string, waitMs = 0): Promise<LockLease> {
  let handle: FileHandle | undefined;
  try {
    const rootStat = await io.lstat(root), directory = (await childDirectory(root, "locks", true))!;
    const directoryStat = await io.lstat(directory), path = join(directory, name);
    handle = await openPrivate(path, constants.O_RDWR | constants.O_CREAT);
    const deadline = performance.now() + waitMs;
    for (;;) {
      try { await new Promise<void>((resolve, reject) => flock(handle!.fd, "exnb", cause => cause ? reject(cause) : resolve())); break; }
      catch (cause) {
        if (!hasCode(cause, "EAGAIN") && !hasCode(cause, "EWOULDBLOCK")) throw cause;
        if (performance.now() >= deadline) throw error("RUN_BUSY", phase);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    const locked = handle; let released = false;
    const check = async () => {
      if (released || await rootDirectory(root, false) !== root || await childDirectory(root, "locks") !== directory) throw error("IO_FAILED", phase);
      const [currentRoot, currentDirectory, named, pinned] = await Promise.all([io.lstat(root), io.lstat(directory), io.lstat(path), locked.stat()]);
      if (rootStat.dev !== currentRoot.dev || rootStat.ino !== currentRoot.ino
        || directoryStat.dev !== currentDirectory.dev || directoryStat.ino !== currentDirectory.ino
        || named.dev !== pinned.dev || named.ino !== pinned.ino || !named.isFile() || named.nlink !== 1
        || (named.mode & 0o777) !== 0o600 || named.uid !== pinned.uid) throw error("IO_FAILED", phase);
    };
    await check(); await syncDirectory(directory);
    return { check, async release() { if (!released) { released = true; await io.close(locked); } } };
  } catch (cause) {
    if (handle) await io.close(handle).catch(() => {});
    throw RunnerError.is(cause) ? cause : error("IO_FAILED", phase, cause);
  }
}
