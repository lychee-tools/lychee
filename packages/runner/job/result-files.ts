/** Job result publication under jobs.lock; strict reads are owned by store/job-results. */
import { constants } from "node:fs";
import { join } from "node:path";
import { publishJsonLines } from "../store/publish.ts";
import { readJobResults } from "../store/job-results.ts";
import { verifyPublishedFile } from "../store/catalog.ts";
import { io, openPrivate, sameFile, writeBytes } from "../store/files.ts";
import { resultFolder } from "../store/result-paths.ts";
import { error, withCleanup } from "../errors.ts";
import { checkJobRunResult, type JobRunResult } from "./result-schema.ts";
import { jobResultLine } from "../store/result-lines.ts";

function valid(ok: unknown): asserts ok { if (!ok) throw error("INVALID_DATA", "results"); }
/** Explicit rebuild and first creation are the only whole-collection publication paths. */
export async function replaceJobResults(root: string, jobId: string, rows: Iterable<JobRunResult>, beforePublish?: () => Promise<void>): Promise<void> {
  const folder = (await resultFolder(root, "jobs", true))!;
  await publishJsonLines(folder, jobId, rows, beforePublish, jobResultLine);
}
export function compareResults(a: JobRunResult, b: JobRunResult): number {
  return a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
}

/** Append order is publication order; time/runId ordering belongs only to queries/rebuild. */
export async function appendJobResult(root: string, result: JobRunResult, checkSource?: () => Promise<void>): Promise<void> {
  try {
    valid(checkJobRunResult(result));
    const index = await readJobResults(root, result.jobId);
    valid(index && !index.rows.has(result.runId));
    const handle = await openPrivate(join((await resultFolder(root, "jobs"))!, `${result.jobId}.jsonl`), constants.O_WRONLY | constants.O_APPEND);
    await withCleanup(async () => {
      await verifyPublishedFile(index.file);
      if (!sameFile(await io.stat(handle), index.file.identity)) throw error("IO_FAILED", "identity");
      await checkSource?.();
      await writeBytes(handle, Buffer.from(jobResultLine(result)));
      await checkSource?.();
    }, () => io.close(handle));
  } catch (cause) { throw error("IO_FAILED", "result_append", cause); }
}
