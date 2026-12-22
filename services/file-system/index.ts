import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { readdir, rename } from "node:fs/promises";
import { posix } from "node:path";
import { defineService, type AuditCallback, type AuditEntryOf } from "@lychee-tools/contract";
import { audits, type FileSystemAuditEntry } from "./audit.js";
import { createDirectory } from "./create-directory.js";
import { directory, fileSystemError, metadata, resolveDirectory, sameIdentity } from "./files.js";
import { trashItem } from "./trash.js";
import { captureRequest, FileSystemError, formatTime, operations, validSegment } from "./protocol.js";
import type { DeleteRequest, FileSystemClient, FileSystemEffects, FileSystemEntry, MoveRequest } from "./protocol.js";
import { summarizeFileSystemAudit } from "./summarize-audit.js";

export { FileSystemError } from "./protocol.js";
export { summarizeFileSystemAudit, type FileSystemAuditSummary } from "./summarize-audit.js";
export type { CreateDirectoryRequest, CreateDirectoryResult, DeleteRequest, DeleteResult,
  FileSystemClient, FileSystemEffects, FileSystemEntry, FileSystemErrorCode, ListRequest, MoveRequest } from "./protocol.js";

export type { FileSystemAuditEntry } from "./audit.js";

type Facts<P> = P extends { callId: string } ? Omit<P, "callId"> : never;
type AuditRequest = Facts<Extract<FileSystemAuditEntry, { event: "file-system.request" }>["payload"]>;
type AuditResponse = Extract<FileSystemAuditEntry, { event: "file-system.response" }>;
type Completed = Facts<Extract<AuditResponse["payload"], { status: "completed" }>>;
type CreateDirectoryAudit = Extract<AuditRequest, { operation: "createDirectory" }>;
type AuditedCall =
  | { request: Exclude<AuditRequest, CreateDirectoryAudit>; effects?: never }
  | { request: CreateDirectoryAudit; effects: FileSystemEffects };

function withEffects(error: FileSystemError, effects: FileSystemEffects | undefined) {
  if (effects) {
    const snapshot = structuredClone(effects);
    Object.freeze(snapshot.created);
    Object.freeze(snapshot.uncertain);
    Object.defineProperty(error, "effects", { value: Object.freeze(snapshot) });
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

type FileSystemService = {
  readonly description: string;
  readonly operations: typeof operations;
  readonly audits: typeof audits;
  readonly createClient: (audit: AuditCallback<FileSystemAuditEntry>) => Promise<FileSystemClient>;
  readonly summarizeAudit: typeof summarizeFileSystemAudit;
};

/** Resolve a host-selected absolute directory once and bind a Lychee Service to it. */
export function createFileSystemService(rootPath: string): FileSystemService {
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
    audits,
    summarizeAudit: summarizeFileSystemAudit,
    async createClient(audit: AuditCallback<AuditEntryOf<typeof audits>>): Promise<FileSystemClient> {
      async function run<T>(call: AuditedCall, work: () => Promise<T>, project: (result: T) => Completed): Promise<T> {
        const callId = randomUUID();
        try { await audit({ event: "file-system.request", payload: { callId, ...call.request } }); }
        catch { throw withEffects(new FileSystemError("AUDIT_REQUEST_FAILED"), call.effects); }
        let payload: AuditResponse["payload"];
        let outcome: { ok: true; result: T } | { ok: false; error: FileSystemError };
        try {
          const result = await work();
          payload = { callId, ...project(result) };
          outcome = { ok: true, result };
        } catch (error) {
          const safe = fileSystemError(error);
          payload = call.effects
            ? { callId, operation: call.request.operation, status: "failed", code: safe.code, effects: call.effects }
            : { callId, operation: call.request.operation, status: "failed", code: safe.code };
          outcome = { ok: false, error: safe };
        }
        if ("effects" in payload) payload.effects = structuredClone(payload.effects);
        try { await audit({ event: "file-system.response", payload }); }
        catch { throw withEffects(new FileSystemError("AUDIT_RESPONSE_FAILED"), call.effects); }
        if (!outcome.ok) throw withEffects(outcome.error, call.effects);
        return outcome.result;
      }
      return {
        async list(input) {
          const request = captureRequest("list", input);
          return run({ request: { operation: "list", ...request } }, async () => {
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
          }, result => ({ operation: "list", status: "completed", entryCount: result.length }));
        },
        async delete(input) {
          const request = captureRequest("delete", input);
          return run({ request: { operation: "delete", ...request } }, () => trash(request),
            () => ({ operation: "delete", status: "completed" }));
        },
        async move(input) {
          const request = captureRequest("move", input);
          return run({ request: { operation: "move", ...request } }, () => move(request),
            ({ ctime }) => ({ operation: "move", status: "completed", ctime }));
        },
        async createDirectory(input) {
          const request = captureRequest("createDirectory", input);
          const effects: FileSystemEffects = { created: [], uncertain: [] };
          return run({ request: { operation: "createDirectory", ...request }, effects }, async () => {
            await createDirectory(root, rootIdentity, request, effects);
            return { created: effects.created };
          }, () => ({ operation: "createDirectory", status: "completed", effects }));
        },
      };
    },
  });
}
