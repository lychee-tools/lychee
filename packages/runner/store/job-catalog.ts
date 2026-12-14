/** Raw/saved identity reconciliation for execution admission and rebuild discovery, plus the name-only run-ID probe. */
import { join } from "node:path";
import { jobResultFiles, runFiles, verifyPublishedFile, type PublishedFile, type RunFile } from "./catalog.ts";
import { childDirectory, hasCode, io } from "./files.ts";
import { RunnerError, error } from "../errors.ts";
import { readJobResults } from "./job-results.ts";
import type { JobRunResult, JobRunSummary } from "../types.ts";

export type JobCatalog = { files: Map<string, RunFile>; results: Map<string, PublishedFile>; owners: Set<string> };
export async function discoverJobs(root: string): Promise<JobCatalog> {
  try {
    const files = new Map((await runFiles(root)).map(file => [file.runId, file]));
    const results = await jobResultFiles(root);
    return { files, results, owners: new Set([...results.keys(), ...[...files.values()].map(file => file.jobId)]) };
  } catch (cause) { throw RunnerError.is(cause) ? cause : error("IO_FAILED", "catalog", cause); }
}

/** Validate saved collections and their raw identities before execution or ID allocation. */
export async function savedResults<TSummary extends JobRunSummary = JobRunSummary>(root: string, catalog: JobCatalog, owners: Iterable<string>): Promise<Map<string, JobRunResult<TSummary>[]>> {
  const results = new Map<string, JobRunResult<TSummary>[]>(), identities = new Map<string, string>();
  for (const jobId of owners) {
    const index = await readJobResults<TSummary>(root, jobId, catalog.results.get(jobId));
    if (!index) throw error("INVALID_DATA", "results");
    const rows = [...index.rows.values()];
    for (const row of rows) {
      const source = catalog.files.get(row.runId), previous = identities.get(row.runId);
      if (source && source.jobId !== jobId || previous !== undefined) throw error("INVALID_DATA", "results");
      identities.set(row.runId, jobId);
    }
    for (const file of catalog.files.values()) if (file.jobId === jobId) await verifyPublishedFile(file);
    results.set(jobId, rows);
  }
  return results;
}

/**
 * Answers whether a candidate runId already names a raw file in any Job directory, by name only
 * (no payload is opened and results are not consulted). The Job directories are validated once, up front.
 */
export async function jobRunIdProbe(root: string): Promise<(runId: string) => Promise<boolean>> {
  const folders: string[] = [];
  try {
    const jobs = await childDirectory(root, "jobs");
    if (jobs) for (const name of await io.readdir(jobs)) {
      const folder = name.startsWith(".") ? null : await childDirectory(jobs, name);
      if (folder) folders.push(folder);
    }
  } catch (cause) { throw RunnerError.is(cause) ? cause : error("IO_FAILED", "run-id", cause); }
  return async runId => {
    for (const folder of folders) {
      try { await io.lstat(join(folder, `${runId}.jsonl`)); return true; }
      catch (cause) { if (!hasCode(cause, "ENOENT")) throw error("IO_FAILED", "run-id", cause); }
    }
    return false;
  };
}

/** Whether `jobs/<jobId>/<runId>.jsonl` exists, by name only; the raw file is the authority for a runId's owning Job. */
export async function rawFileExists(root: string, jobId: string, runId: string): Promise<boolean> {
  try {
    const jobs = await childDirectory(root, "jobs"), folder = jobs ? await childDirectory(jobs, jobId) : null;
    if (!folder) return false;
    await io.lstat(join(folder, `${runId}.jsonl`)); return true;
  } catch (cause) {
    if (RunnerError.is(cause)) throw cause;
    if (hasCode(cause, "ENOENT")) return false;
    throw error("IO_FAILED", "results", cause);
  }
}
