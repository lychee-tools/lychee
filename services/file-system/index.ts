import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { readdir, rename } from "node:fs/promises";
import { posix } from "node:path";
import { defineService, type AuditCallback } from "@lychee-tools/contract";
import { directory, fileSystemError, metadata, resolveDirectory, sameIdentity } from "./files.js";
import { trashItem } from "./trash.js";
import { captureRequest, FileSystemError, formatTime, operations, validSegment } from "./protocol.js";
import type { DeleteRequest, FileSystemClient, FileSystemEntry, FileSystemErrorCode, MoveRequest, OperationName } from "./protocol.js";

export { FileSystemError } from "./protocol.js";
export type { DeleteRequest, DeleteResult, FileSystemClient, FileSystemEntry, FileSystemErrorCode, ListRequest, MoveRequest } from "./protocol.js";

type AuditIdentity = { callId: string; operation: OperationName };
export type FileSystemAuditEntry =
  | { event: "file-system.request"; payload: AuditIdentity & { path: string; ctime?: string; destination?: string } }
  | { event: "file-system.response"; payload: AuditIdentity & (
    { status: "completed"; entryCount?: number; ctime?: string } | { status: "failed"; code: FileSystemErrorCode }
  ) };

function entryType(stat: BigIntStats): FileSystemEntry["type"] {
  if (stat.isFile()) return "file";
  if (stat.isDirectory()) return "directory";
  if (stat.isSymbolicLink()) return "symlink";
  return "other";
}

function entry(path: string, stat: BigIntStats): FileSystemEntry {
  const type = entryType(stat);
  const size = type === "file" ? Number(stat.size) : null;
  if (size !== null && (!Number.isSafeInteger(size) || size < 0)) throw new FileSystemError("IO_FAILED");
  return { path, type, size, mtime: formatTime(stat.mtimeNs), ctime: formatTime(stat.ctimeNs) };
}

/** Resolve a host-selected absolute directory once and bind a Lychee Service to it. */
export function createFileSystemService(rootPath: string) {
  if (typeof rootPath !== "string" || !posix.isAbsolute(rootPath) || !rootPath.isWellFormed() || rootPath.includes("\0")) {
    throw new FileSystemError("INVALID_REQUEST");
  }
  if (process.platform !== "darwin" && process.platform !== "linux") throw new FileSystemError("UNSUPPORTED_PLATFORM");
  const { path: root, identity: rootIdentity } = resolveDirectory(rootPath);
  async function checkRoot() {
    if (!sameIdentity(rootIdentity, await directory(root))) throw new FileSystemError("REVALIDATE");
  }
  async function source(absolute: string, ctime: string): Promise<BigIntStats> {
    await directory(posix.dirname(absolute));
    const stat = await metadata(absolute);
    if (!stat) throw new FileSystemError("NOT_FOUND");
    if (!stat.isFile() && !stat.isDirectory()) throw new FileSystemError("INVALID_REQUEST");
    if (formatTime(stat.ctimeNs) !== ctime) throw new FileSystemError("REVALIDATE");
    return stat;
  }
  async function checkSource(absolute: string, ctime: string, initial: BigIntStats) {
    if (!sameIdentity(initial, await source(absolute, ctime))) throw new FileSystemError("REVALIDATE");
  }
  async function move({ path, ctime, destination }: MoveRequest): Promise<FileSystemEntry> {
    await checkRoot();
    const from = posix.join(root, path), to = posix.join(root, destination);
    const initial = await source(from, ctime);
    const parent = posix.dirname(to);
    const parentIdentity = await directory(parent);
    if (await metadata(to)) throw new FileSystemError("ALREADY_EXISTS");
    await checkRoot();
    await checkSource(from, ctime, initial);
    // Node exposes only a path-based rename, not an exclusive POSIX rename.
    if (!sameIdentity(parentIdentity, await directory(parent))) throw new FileSystemError("REVALIDATE");
    if (await metadata(to)) throw new FileSystemError("ALREADY_EXISTS");
    await rename(from, to);
    await checkRoot();
    await directory(posix.dirname(from));
    if (!sameIdentity(parentIdentity, await directory(parent))) throw new FileSystemError("IO_FAILED");
    const result = await metadata(to);
    if (!sameIdentity(initial, result) || await metadata(from)) throw new FileSystemError("IO_FAILED");
    return entry(destination, result);
  }
  async function trash({ path, ctime }: DeleteRequest): Promise<{ trashed: true }> {
    await checkRoot();
    const absolute = posix.join(root, path);
    const initial = await source(absolute, ctime);
    await trashItem(absolute, initial, async () => {
      await checkRoot();
      await checkSource(absolute, ctime, initial);
    });
    await checkRoot();
    return { trashed: true };
  }

  return defineService({
    description: "List file metadata, move items, and send items to the user Trash under a host-selected directory.",
    operations,
    async createClient(audit: AuditCallback<FileSystemAuditEntry>): Promise<FileSystemClient> {
      async function run<T>(operation: OperationName, request: { path: string; ctime?: string; destination?: string },
        work: () => T | Promise<T>, project: (result: T) => { entryCount?: number; ctime?: string } = () => ({})): Promise<T> {
        const identity = { callId: randomUUID(), operation };
        try { await audit({ event: "file-system.request", payload: { ...identity, ...request } }); }
        catch { throw new FileSystemError("AUDIT_REQUEST_FAILED"); }
        let response: FileSystemAuditEntry & { event: "file-system.response" };
        let outcome: { ok: true; result: T } | { ok: false; error: FileSystemError };
        try {
          const result = await work();
          response = { event: "file-system.response", payload: { ...identity, status: "completed", ...project(result) } };
          outcome = { ok: true, result };
        } catch (error) {
          const safe = fileSystemError(error);
          response = { event: "file-system.response", payload: { ...identity, status: "failed", code: safe.code } };
          outcome = { ok: false, error: safe };
        }
        try { await audit(response); }
        catch { throw new FileSystemError("AUDIT_RESPONSE_FAILED"); }
        if (!outcome.ok) throw outcome.error;
        return outcome.result;
      }
      return {
        async list(input) {
          const request = captureRequest("list", input);
          return run("list", request, async () => {
            await checkRoot();
            const absolute = posix.join(root, request.path);
            const identity = await directory(absolute);
            const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
            const names: string[] = [];
            for (const bytes of await readdir(absolute, { encoding: "buffer" })) {
              let name: string;
              try { name = decoder.decode(bytes); } catch { continue; }
              if (validSegment(name)) names.push(name);
            }
            if (!sameIdentity(identity, await directory(absolute))) throw new FileSystemError("REVALIDATE");
            const entries: FileSystemEntry[] = [];
            for (const name of names.sort()) {
              const stat = await metadata(posix.join(absolute, name));
              // A child can disappear between readdir and lstat.
              if (stat) entries.push(entry(posix.join(request.path, name), stat));
            }
            await checkRoot();
            if (!sameIdentity(identity, await directory(absolute))) throw new FileSystemError("REVALIDATE");
            return entries;
          }, result => ({ entryCount: result.length }));
        },
        async delete(input) {
          const request = captureRequest("delete", input);
          return run("delete", request, () => trash(request));
        },
        async move(input) {
          const request = captureRequest("move", input);
          return run("move", request, () => move(request), result => ({ ctime: result.ctime }));
        },
      };
    },
  });
}
