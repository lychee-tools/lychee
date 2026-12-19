import { lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { posix } from "node:path";
import { FileSystemError } from "./protocol.js";

export function osCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

export function fileSystemError(error: unknown): FileSystemError {
  if (error instanceof FileSystemError) return error;
  switch (osCode(error)) {
    case "ENOENT": return new FileSystemError("NOT_FOUND");
    case "ENOTDIR":
    case "ELOOP":
    case "ENAMETOOLONG": return new FileSystemError("INVALID_REQUEST");
    case "EEXIST":
    case "ENOTEMPTY": return new FileSystemError("ALREADY_EXISTS");
    default: return new FileSystemError("IO_FAILED");
  }
}

function* prefixes(path: string) {
  let current = "/";
  yield current;
  for (const segment of path.slice(1).split("/")) {
    if (!segment) continue;
    current = posix.join(current, segment);
    yield current;
  }
}

function requireDirectory(stat: BigIntStats): BigIntStats {
  if (!stat.isDirectory()) throw new FileSystemError("INVALID_REQUEST");
  return stat;
}

export function resolveDirectory(path: string): { path: string; identity: BigIntStats } {
  try {
    const bytes = realpathSync.native(path, { encoding: "buffer" });
    let resolved: string;
    try { resolved = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new FileSystemError("INVALID_REQUEST"); }
    let identity!: BigIntStats;
    for (const prefix of prefixes(resolved)) identity = requireDirectory(lstatSync(prefix, { bigint: true }));
    return { path: resolved, identity };
  } catch (error) { throw fileSystemError(error); }
}

// Check every component; Node's path-based operations cannot pin these ancestors against concurrent replacement.
export async function directory(path: string, create = false): Promise<BigIntStats> {
  let stat!: BigIntStats;
  for (const prefix of prefixes(path)) {
    let current = await metadata(prefix);
    if (!current && create) {
      try { await mkdir(prefix, { mode: 0o700 }); }
      catch (error) { if (osCode(error) !== "EEXIST") throw error; }
      current = await metadata(prefix);
    }
    if (!current) throw new FileSystemError("NOT_FOUND");
    stat = requireDirectory(current);
  }
  return stat;
}

export async function metadata(path: string): Promise<BigIntStats | undefined> {
  try { return await lstat(path, { bigint: true }); }
  catch (error) {
    if (osCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

export function sameIdentity(a: BigIntStats, b: BigIntStats | undefined): b is BigIntStats {
  return b !== undefined && a.dev === b.dev && a.ino === b.ino && (a.mode & 0o170000n) === (b.mode & 0o170000n);
}
