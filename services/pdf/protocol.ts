import { Type } from "typebox";
import type { JsonSchemaObject, SchemaValue } from "@lychee-tools/contract";
import { Compile } from "typebox/compile";
import { argument, capture } from "./capture.js";

const messages = {
  INVALID_REQUEST: "Invalid PDF request, path, directory, or page selection.",
  INVALID_PDF: "The PDF is invalid, unsupported, or exceeds the processing limits.",
  NOT_FOUND: "The requested file or required directory does not exist.",
  REVALIDATE: "The status-change time or file identity no longer matches. Re-read and retry.",
  ALREADY_EXISTS: "The destination already exists, possibly under an equivalent name.",
  IO_FAILED: "The PDF operation failed or could not be confirmed. Verify local state before retrying a write.",
  AUDIT_REQUEST_FAILED: "The request audit was not acknowledged. No file operation was started.",
  AUDIT_RESPONSE_FAILED: "The response audit was not acknowledged. A write may already have taken effect.",
  UNSUPPORTED_PLATFORM: "The PDF service requires macOS or Linux and Node.js 24 or later.",
} as const;

export type PdfErrorCode = keyof typeof messages;
export const errorCode = { type: "string", enum: Object.keys(messages) as PdfErrorCode[] } as const;
export function isPdfErrorCode(value: unknown): value is PdfErrorCode {
  return typeof value === "string" && Object.hasOwn(messages, value);
}
export class PdfError extends Error {
  readonly code: PdfErrorCode;
  declare readonly effects?: PdfEffects;
  constructor(code: PdfErrorCode) {
    super(messages[code]);
    this.name = "PdfError";
    this.code = code;
  }
}

export const limits = { fileBytes: 50_000_000, totalBytes: 100_000_000, pages: 512, items: 16, timeoutMs: 10_000 } as const;
export const closed = { additionalProperties: false } as const;
const segment = String.raw`(?!\.{1,2}(?:/|(?![\s\S])))[^/\u0000-\u001f\u007f-\u009f]{1,255}`;
const path = { type: "string", pattern: String.raw`^${segment}(?:/${segment})*(?![\s\S])`, description: "Root-relative POSIX file path." } as const;
const timestampPattern = String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{9}Z(?![\s\S])`;
const timestampCheck = new RegExp(timestampPattern, "u");
export const ctime = { type: "string", pattern: timestampPattern, description: "POSIX status-change time in UTC with nine fractional digits." } as const;
const pages = { type: "string", pattern: String.raw`^[0-9]+(?:-[0-9]+)?(?:,[0-9]+(?:-[0-9]+)?)*(?![\s\S])`, description: "Ascending, non-overlapping 1-based pages or increasing ranges, e.g. 1-3,5,9." } as const;
const source = { type: "object", required: ["path", "ctime"], properties: { path, ctime }, ...closed } as const;
const part = { type: "object", required: ["destination", "pages"], properties: { destination: path, pages }, ...closed } as const;
const inputs = {
  countPages: { type: "object", required: ["path"], properties: { path }, ...closed } as const,
  read: { type: "object", required: ["path"], properties: { path, pages }, ...closed } as const,
  split: { type: "object", required: ["source", "parts"], properties: { source, parts: { type: "array", items: part, minItems: 2, maxItems: limits.items } }, ...closed } as const,
  extract: { type: "object", required: ["source", "destination", "pages"], properties: { source, destination: path, pages }, ...closed } as const,
  merge: { type: "object", required: ["sources", "destination"], properties: { sources: { type: "array", items: source, minItems: 2, maxItems: limits.items }, destination: path }, ...closed } as const,
};
export const operations = {
  countPages: {
    kind: "read", description: "Validate a PDF and count its physical pages. Return its observed ctime for later writes.",
    inputSchema: inputs.countPages, outputSchema: { type: "object", required: ["totalPages", "ctime"], properties: { totalPages: { type: "integer", minimum: 1, maximum: limits.pages }, ctime }, ...closed } as const,
  },
  read: {
    kind: "read", description: "Return original PDF bytes, or a standalone PDF of selected pages, as base64 with the source ctime.",
    inputSchema: inputs.read, outputSchema: { type: "object", required: ["data", "ctime"], properties: { data: { type: "string", contentEncoding: "base64" }, ctime }, ...closed } as const,
  },
  split: {
    kind: "write", description: "Write selected pages into separate PDFs, covering every source page exactly once. Leave the source untouched.",
    inputSchema: inputs.split, outputSchema: { type: "array", items: source } as const,
  },
  extract: {
    kind: "write", description: "Write selected pages into one new PDF. Leave the source untouched.",
    inputSchema: inputs.extract, outputSchema: source,
  },
  merge: {
    kind: "write", description: "Concatenate distinct PDFs in order into one new PDF. Leave all sources untouched.",
    inputSchema: inputs.merge, outputSchema: source,
  },
} as const;

export type PdfPath = SchemaValue<typeof source>;
export const effectsSchema = {
  type: "object", required: ["created", "uncertain"], ...closed,
  properties: {
    created: {
      type: "array", items: source, maxItems: limits.items,
      description: "Confirmed published output references in publication order, with each output's post-publication ctime.",
    },
    uncertain: {
      type: "array", items: path, maxItems: 1,
      description: "Relative output path with an unconfirmed publication attempt. Empty if no such attempt was observed.",
    },
  },
} as const;
export type PdfEffects = SchemaValue<typeof effectsSchema>;
export type PdfRequest<K extends keyof typeof inputs> = SchemaValue<(typeof inputs)[K]>;
export interface PdfClient {
  countPages(request: PdfRequest<"countPages">): Promise<{ totalPages: number; ctime: string }>;
  read(request: PdfRequest<"read">): Promise<{ data: string; ctime: string }>;
  split(request: PdfRequest<"split">): Promise<PdfPath[]>;
  extract(request: PdfRequest<"extract">): Promise<PdfPath>;
  merge(request: PdfRequest<"merge">): Promise<PdfPath>;
}
export type Operation = keyof PdfClient;
export type WriteOperation = Exclude<Operation, "countPages" | "read">;

const compile = <S extends JsonSchemaObject>(schema: S) => Compile(Type.Unsafe<SchemaValue<S>>(schema));
const validators = {
  countPages: compile(inputs.countPages), read: compile(inputs.read), split: compile(inputs.split),
  extract: compile(inputs.extract), merge: compile(inputs.merge),
};
export function request<K extends Operation>(operation: K, value: unknown): PdfRequest<K> {
  const copy = capture(value);
  argument(validators[operation].Check(copy));
  return copy as PdfRequest<K>;
}

export function checkPath(path: string) {
  argument(path.split("/").every(validSegment));
}
export function checkSource(source: PdfPath) {
  checkPath(source.path);
  argument(isTimestamp(source.ctime));
}

export function selectPages(pages: string): number[] {
  const selection: number[] = [];
  let previous = 0;
  for (const item of pages.split(",")) {
    const [start, end] = item.split("-").map(Number);
    argument(Number.isSafeInteger(start) && start > previous && (end === undefined || Number.isSafeInteger(end) && end > start));
    const last = end ?? start;
    argument(last <= limits.pages);
    for (let n = start; n <= last; n++) selection.push(n);
    previous = last;
  }
  return selection;
}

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
  if (!Number.isFinite(date.valueOf())) throw new PdfError("IO_FAILED");
  const timestamp = `${date.toISOString().slice(0, -5)}.${String(fraction).padStart(9, "0")}Z`;
  if (!timestampCheck.test(timestamp)) throw new PdfError("IO_FAILED");
  return timestamp;
}
