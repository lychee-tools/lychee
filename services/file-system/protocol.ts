import { isProxy } from "node:util/types";
import type { SchemaValue } from "@lychee-tools/contract";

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
export const errorCode = { type: "string", enum: Object.keys(messages) as FileSystemErrorCode[] } as const;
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
export type FileSystemEffects = SchemaValue<typeof effectsSchema>;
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

export const closed = { additionalProperties: false } as const;
const segment = String.raw`(?!\.{1,2}(?:/|(?![\s\S])))[^/\u0000-\u001f\u007f-\u009f]{1,255}`;
const relative = String.raw`${segment}(?:/${segment})*`;
const path = { type: "string", pattern: String.raw`^${relative}(?![\s\S])`, description: "Root-relative POSIX path; at most 255 UTF-8 bytes per segment." } as const;
const listPath = { ...path, pattern: String.raw`^(?:${relative})?(?![\s\S])`, description: "Root-relative POSIX directory path, or an empty string for the root." } as const;
const timestampPattern = String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{9}Z(?![\s\S])`;
export const timestamp = { type: "string", pattern: timestampPattern, description: "RFC 3339 UTC timestamp with exactly nine fractional digits." } as const;
const timestampCheck = new RegExp(timestampPattern, "u");
const createdPaths = { type: "array", items: path } as const;
export const effectsSchema = {
  type: "object", required: ["created", "uncertain"], ...closed,
  properties: {
    created: {
      ...createdPaths, description: "Confirmed relative directory paths in creation order. Empty if no creation was confirmed.",
    },
    uncertain: {
      type: "array", items: path, maxItems: 1,
      description: "Attempted directory path whose creation could not be confirmed or ruled out. Empty if no such attempt was observed.",
    },
  },
} as const;
const listRequest = { type: "object", required: ["path"], properties: { path: listPath }, ...closed } as const;
const deleteRequest = { type: "object", required: ["path", "ctime"], properties: { path, ctime: timestamp }, ...closed } as const;
const moveRequest = { type: "object", required: ["path", "ctime", "destination"], properties: { path, ctime: timestamp, destination: path }, ...closed } as const;
const entry = { type: "object", required: ["path", "type", "size", "mtime", "ctime"], properties: {
  path,
  type: { anyOf: [{ type: "string", const: "file" }, { type: "string", const: "directory" }, { type: "string", const: "symlink" }, { type: "string", const: "other" }] },
  size: { anyOf: [{ type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER }, { type: "null" }] },
  mtime: timestamp,
  ctime: timestamp,
}, ...closed } as const;

export const operations = {
  list: {
    kind: "read",
    description: "List the immediate children of a directory under the configured root. Returns metadata, never file contents.",
    inputSchema: listRequest,
    outputSchema: { type: "array", items: entry } as const,
  },
  delete: {
    kind: "write",
    description: "Send a file or directory to the user Trash. Supply the exact ctime from list; re-list and revalidate on mismatch.",
    inputSchema: deleteRequest,
    outputSchema: { type: "object", required: ["trashed"], properties: { trashed: { type: "boolean", const: true } }, ...closed } as const,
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
    inputSchema: { type: "object", required: ["path"], properties: { path, parents: { type: "boolean" } }, ...closed } as const,
    outputSchema: { type: "object", required: ["created"], properties: { created: createdPaths }, ...closed } as const,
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
