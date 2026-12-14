/** Strict saved Job result collections; metadata is pinned and orphan rows remain validated facts. */
import { join } from "node:path";
import { resultFolder } from "./result-paths.ts";
import { capturePublishedFile, type PublishedFile } from "./catalog.ts";
import { maxJobResultLineBytes, readResultLines } from "./result-lines.ts";
import { error } from "../errors.ts";
import { checkJobRunResult, type JobRunResult } from "../job/result-schema.ts";
import type { JobRunSummary } from "../types.ts";

function valid(ok: unknown): asserts ok { if (!ok) throw error("INVALID_DATA", "results"); }
export type JobResultIndex<TSummary extends JobRunSummary = JobRunSummary> = { rows: Map<string, JobRunResult<TSummary>>; file: PublishedFile };

/** A discovered file disappearing/replacing is IO_FAILED; a cold absent collection returns null. */
export async function readJobResults<TSummary extends JobRunSummary = JobRunSummary>(root: string, jobId: string, knownFile?: PublishedFile): Promise<JobResultIndex<TSummary> | null> {
  let file = knownFile;
  if (!file) {
    const folder = await resultFolder(root, "jobs");
    if (!folder) return null;
    const discovered = await capturePublishedFile(join(folder, `${jobId}.jsonl`), "allow-missing");
    if (!discovered) return null;
    file = discovered;
  }
  const rows = new Map<string, JobRunResult<TSummary>>();
  await readResultLines(file, text => {
    let value: unknown;
    try { value = JSON.parse(text); } catch (cause) { throw error("INVALID_DATA", "results", cause); }
    valid(checkJobRunResult(value) && value.jobId === jobId && !rows.has(value.runId));
    // The project-selected generic is a static interpretation, not project-field certification.
    rows.set(value.runId, value as JobRunResult<TSummary>);
  }, maxJobResultLineBytes);
  return { rows, file };
}
