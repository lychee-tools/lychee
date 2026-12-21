import { Type } from "typebox";
import { isProxy } from "node:util/types";

const messages = {
  INVALID_REQUEST: "Invalid file-system request, path, directory, or entry type. Symlinks are not allowed on this path.",
  NOT_FOUND: "The requested entry or directory does not exist.",
  REVALIDATE: "The status-change time or entry identity no longer matches. Re-list and revalidate before retrying.",
  ALREADY_EXISTS: "The destination already exists, possibly under an equivalent name.",
  IO_FAILED: "The file-system operation failed or could not be confirmed. Re-list before retrying a write.",
  AUDIT_REQUEST_FAILED: "The request audit was not acknowledged. No file-system operation was started.",
  AUDIT_RESPONSE_FAILED: "The response audit was not acknowledged. A write may already have taken effect.",
  UNSUPPORTED_PLATFORM: "The file-system service requires macOS or Linux and Node.js 24 or later.",
} as const;

export type FileSystemErrorCode = keyof typeof messages;
export function isFileSystemErrorCode(value: unknown): value is FileSystemErrorCode {
  return typeof value === "string" && Object.hasOwn(messages, value);
}
export class FileSystemError extends Error {
  readonly code: FileSystemErrorCode;
  declare readonly effects?: FileSystemEffects;
  constructor(code: FileSystemErrorCode) {
    super(messages[code]);
    this.name = "FileSystemError";
    this.code = code;
  }
}

export interface ListRequest { path: string }
export interface DeleteRequest { path: string; ctime: string }
export interface MoveRequest extends DeleteRequest { destination: string }
export interface CreateDirectoryRequest { path: string; parents?: boolean }
export type CreateDirectoryResult = { created: string[] };
export type FileSystemEffects = { created: string[]; uncertain: string[] };
export interface FileSystemEntry {
  path: string;
  type: "file" | "directory" | "symlink" | "other";
  size: number | null;
  mtime: string;
  ctime: string;
}
export interface DeleteResult { trashed: true }
export interface FileSystemClient {
  list(request: ListRequest): Promise<FileSystemEntry[]>;
  delete(request: DeleteRequest): Promise<DeleteResult>;
  move(request: MoveRequest): Promise<FileSystemEntry>;
  createDirectory(request: CreateDirectoryRequest): Promise<CreateDirectoryResult>;
}

const closed = { additionalProperties: false };
const segment = String.raw`(?!\.{1,2}(?:/|(?![\s\S])))[^/\u0000-\u001f\u007f-\u009f]{1,255}`;
const relative = String.raw`${segment}(?:/${segment})*`;
const path = Type.String({ pattern: String.raw`^${relative}(?![\s\S])`, description: "Root-relative POSIX path; at most 255 UTF-8 bytes per segment." });
const listPath = Type.String({ ...path, pattern: String.raw`^(?:${relative})?(?![\s\S])`, description: "Root-relative POSIX directory path, or an empty string for the root." });
const timestampPattern = String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{9}Z(?![\s\S])`;
const timestamp = Type.String({ pattern: timestampPattern, description: "RFC 3339 UTC timestamp with exactly nine fractional digits." });
const timestampCheck = new RegExp(timestampPattern, "u");
const listRequest = Type.Object({ path: listPath }, closed);
const deleteRequest = Type.Object({ path, ctime: timestamp }, closed);
const moveRequest = Type.Object({ path, ctime: timestamp, destination: path }, closed);
const entry = Type.Object({
  path,
  type: Type.Union([Type.Literal("file"), Type.Literal("directory"), Type.Literal("symlink"), Type.Literal("other")]),
  size: Type.Union([Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }), Type.Null()]),
  mtime: timestamp,
  ctime: timestamp,
}, closed);

export const operations = {
  list: {
    kind: "read",
    description: "List the immediate children of a directory under the configured root. Returns metadata, never file contents.",
    inputSchema: listRequest,
    outputSchema: Type.Array(entry),
  },
  delete: {
    kind: "write",
    description: "Send a file or directory to the user Trash. Supply the exact ctime from list; re-list and revalidate on mismatch.",
    inputSchema: deleteRequest,
    outputSchema: Type.Object({ trashed: Type.Literal(true) }, closed),
  },
  move: {
    kind: "write",
    description: "Move a file or directory to an unoccupied path under the root. The destination parent must exist. Supply the exact ctime from list; re-list and revalidate on mismatch.",
    inputSchema: moveRequest,
    outputSchema: entry,
  },
  createDirectory: {
    kind: "write",
    description: "Create a directory under the root. Set parents to true to create missing ancestors or reuse an existing directory. Place this call before a dependent write (such as a move or another Service's output) in the same response for one group approval; failed creation skips the later call.",
    inputSchema: Type.Object({ path, parents: Type.Optional(Type.Boolean()) }, closed),
    outputSchema: Type.Object({ created: Type.Array(path) }, closed),
  },
} as const;

export function validSegment(value: string): boolean {
  return value !== "" && value !== "." && value !== ".." && !/[/\p{Cc}\p{Cf}]/u.test(value)
    && value.isWellFormed() && Buffer.byteLength(value, "utf8") <= 255;
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !timestampCheck.test(value)) return false;
  const millis = `${value.slice(0, 23)}Z`;
  const date = new Date(millis);
  return Number.isFinite(date.valueOf()) && date.toISOString() === millis;
}

export function formatTime(nanos: bigint): string {
  const fraction = ((nanos % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n;
  const date = new Date(Number((nanos - fraction) / 1_000_000n));
  if (!Number.isFinite(date.valueOf())) throw new FileSystemError("IO_FAILED");
  const timestamp = `${date.toISOString().slice(0, -5)}.${String(fraction).padStart(9, "0")}Z`;
  if (!timestampCheck.test(timestamp)) throw new FileSystemError("IO_FAILED");
  return timestamp;
}

type Requests = { list: ListRequest; delete: DeleteRequest; move: MoveRequest; createDirectory: CreateDirectoryRequest };
export type OperationName = keyof Requests;
export function captureRequest<K extends OperationName>(operation: K, value: unknown): Requests[K];
export function captureRequest(operation: OperationName, value: unknown): Requests[OperationName] {
  const invalid = () => new FileSystemError("INVALID_REQUEST");
  if (!value || typeof value !== "object" || isProxy(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw invalid();
  const keys = operation === "createDirectory" && Object.hasOwn(value, "parents") ? ["path", "parents"]
    : operation === "list" || operation === "createDirectory" ? ["path"]
    : operation === "delete" ? ["path", "ctime"] : ["path", "ctime", "destination"];
  if (Reflect.ownKeys(value).length !== keys.length) throw invalid();
  function property(key: string): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) throw invalid();
    return descriptor.value;
  }
  const path = property("path");
  if (typeof path !== "string" || !(operation === "list" && path === "") && !path.split("/").every(validSegment)) throw invalid();
  if (operation === "list") return { path };
  if (operation === "createDirectory") {
    if (!Object.hasOwn(value, "parents")) return { path };
    const parents = property("parents");
    if (typeof parents !== "boolean") throw invalid();
    return { path, parents };
  }
  const ctime = property("ctime");
  if (!isTimestamp(ctime)) throw invalid();
  if (operation === "delete") return { path, ctime };
  const destination = property("destination");
  if (typeof destination !== "string" || !destination.split("/").every(validSegment)) throw invalid();
  return { path, ctime, destination };
}
