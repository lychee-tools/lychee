import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { readdir, rename } from "node:fs/promises";
import { posix } from "node:path";
import { defineService, type AuditCallback, type JsonValue } from "@lychee-tools/contract";
import { createDirectory } from "./create-directory.js";
import { directory, fileSystemError, metadata, resolveDirectory, sameIdentity } from "./files.js";
import { trashItem } from "./trash.js";
import { captureRequest, FileSystemError, formatTime, operations, validSegment } from "./protocol.js";
import type { DeleteRequest, FileSystemClient, FileSystemEffects, FileSystemEntry, FileSystemErrorCode, MoveRequest, OperationName } from "./protocol.js";
import { summarizeFileSystemAudit } from "./summarize-audit.js";

export { FileSystemError } from "./protocol.js";
export { summarizeFileSystemAudit, type FileSystemAuditSummary } from "./summarize-audit.js";
export type { CreateDirectoryRequest, CreateDirectoryResult, DeleteRequest, DeleteResult,
  FileSystemClient, FileSystemEffects, FileSystemEntry, FileSystemErrorCode, ListRequest, MoveRequest } from "./protocol.js";

type AuditIdentity = { callId: string; operation: OperationName };
type AuditRequest = { path: string; ctime?: string; destination?: string; parents?: boolean };
export type FileSystemAuditEntry =
  | { event: "file-system.request"; payload: AuditIdentity & AuditRequest }
  | { event: "file-system.response"; payload: AuditIdentity & { effects?: FileSystemEffects } & (
    { status: "completed"; entryCount?: number; ctime?: string } | { status: "failed"; code: FileSystemErrorCode }
  ) };

const failures = new WeakMap<object, { name: string; message: string; code: FileSystemErrorCode; effects: FileSystemEffects }>();
function withEffects(error: FileSystemError, effects: FileSystemEffects | undefined) {
  if (effects) {
    // Keep the programmatic snapshot separate from the human-readable summary.
    failures.set(error, { name: error.name, message: error.message, code: error.code, effects: structuredClone(effects) });
    error.message = describeEffects(error.message, effects);
  }
  return error;
}

function describeEffects(message: string, effects: FileSystemEffects): string {
  const groups: [string, string[]][] = [
    ["Created", effects.created], ["Uncertain", effects.uncertain],
  ];
  const counts = groups.filter(([, paths]) => paths.length > 0).map(([label, paths]) => ({
    count: `${label}: ${paths.length}`, paths,
  }));
  if (!counts.length) return message;
  const hint = effects.uncertain.length ? " Check uncertain paths before retrying." : "";
  // Reserve the counts, punctuation and retry hint before adding names within Runner's UTF-16 limit.
  const budget = Math.floor((1024 - message.length - hint.length -
    counts.reduce((size, { count }) => size + count.length + 2, 0)) / counts.length);
  for (const { count, paths } of counts) {
    let names = "", preview = "";
    for (const [index, path] of paths.entries()) {
      if (path.length > budget) break;
      const next = names ? `${names}, ${JSON.stringify(path)}` : JSON.stringify(path);
      const more = paths.length - index - 1;
      const detail = ` (${next}${more ? ` and ${more} more` : ""})`;
      if (detail.length > budget) break;
      names = next;
      preview = detail;
    }
    message += ` ${count}${preview}.`;
  }
  return message + hint;
}

/** Inspect write evidence associated with a directory creation error from a programmatic client. */
export function captureFileSystemWriteFailure(cause: unknown) {
  if (cause === null || typeof cause !== "object") return undefined;
  const evidence = failures.get(cause);
  if (!evidence) return undefined;
  const result = structuredClone(evidence) satisfies Record<string, JsonValue>;
  return { result, retainIfRecordingFailed: Boolean(result.effects.created.length || result.effects.uncertain.length) };
}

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
    description: "List file metadata, create directories, move items, and send items to the user Trash under a host-selected directory.",
    operations,
    summarizeAudit: summarizeFileSystemAudit,
    async createClient(audit: AuditCallback<FileSystemAuditEntry>): Promise<FileSystemClient> {
      async function run<T>(operation: OperationName, request: AuditRequest, work: () => Promise<T>,
        project: (result: T) => { entryCount?: number; ctime?: string } = () => ({}), effects?: FileSystemEffects): Promise<T> {
        const identity = { callId: randomUUID(), operation };
        try { await audit({ event: "file-system.request", payload: { ...identity, ...request } }); }
        catch { throw withEffects(new FileSystemError("AUDIT_REQUEST_FAILED"), effects); }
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
        if (effects) response.payload.effects = structuredClone(effects);
        try { await audit(response); }
        catch { throw withEffects(new FileSystemError("AUDIT_RESPONSE_FAILED"), effects); }
        if (!outcome.ok) throw withEffects(outcome.error, effects);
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
        async createDirectory(input) {
          const request = captureRequest("createDirectory", input);
          const effects: FileSystemEffects = { created: [], uncertain: [] };
          return run("createDirectory", request, async () => {
            await createDirectory(root, rootIdentity, request, effects);
            return { created: effects.created };
          }, undefined, effects);
        },
      };
    },
  });
}
