/** A saved collection is validated privately and returned only after the complete read succeeds. */
import { constants } from "node:fs";
import { verifyPublishedFile, type PublishedFile } from "./catalog.ts";
import { io, maxRecordLineBytes, prefixLines, privateStat, sameFile } from "./files.ts";
import { error, RunnerError, withCleanup } from "../errors.ts";
import { summaryLimits } from "../result-summary.ts";
import { stringifyJson } from "../json.ts";

// Rebuild retains the terminal error text. Compact JSON does not grow its string encoding.
// Job adds 139 bytes (jobId of length 128), 48 (replace second-precision at with two
// millisecond timestamps), 3 (type), and 11 (summary key), less at least 13 (sequence).
// Conversation keeps turnSequence and adds no jobId, so its net increase is 48 instead.
const maxResultEnvelopeGrowth = 139 + 48 + 3 + 11 - 13;
export const maxResultLineBytes = maxRecordLineBytes + summaryLimits.bytes + maxResultEnvelopeGrowth;

// A compact Job logCounts field adds up to 90 bytes with three maximum safe integers.
export const maxJobResultLineBytes = maxResultLineBytes + 90;

export function resultLine(row: unknown): string { return serializeResultLine(row, maxResultLineBytes); }
export function jobResultLine(row: unknown): string { return serializeResultLine(row, maxJobResultLineBytes); }

function serializeResultLine(row: unknown, limit: number): string {
  const text = stringifyJson(row);
  if (Buffer.byteLength(text) > limit) throw error("INVALID_DATA", "record_size");
  return text + "\n";
}

export async function readResultLines(file: PublishedFile, consume: (text: string) => void, limit = maxResultLineBytes): Promise<void> {
  let size: number | undefined;
  try {
    const handle = await io.open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    await withCleanup(async () => {
      const opened = await io.stat(handle); privateStat(opened, false);
      if (!sameFile(opened, file.identity) || opened.size < file.identity.size) throw error("IO_FAILED", "identity");
      // Managed writers append to this inode or atomically replace the name; they never rewrite its prefix.
      size = opened.size;
      for await (const line of prefixLines(handle, size, limit)) {
        if ("partial" in line) throw error("INVALID_DATA", "results");
        consume(line.text);
      }
    }, () => withCleanup(async () => {
      try { await io.close(handle); }
      catch (cause) { throw error("IO_FAILED", "close", cause); }
    }, async () => {
      // Revalidate publication after close, including a replacement or truncation during the read.
      if (size !== undefined) await verifyPublishedFile(file, size);
    }));
  } catch (cause) {
    throw RunnerError.is(cause) || cause instanceof AggregateError ? cause : error("IO_FAILED", "read", cause);
  }
}
