/** Published results are authoritative for queries; only directory names provide zero-result Job owners. */
import { historyRoot } from "../store/root.ts";
import { jobResultFiles } from "../store/catalog.ts";
import { childDirectory, io } from "../store/files.ts";
import { readJobResults } from "../store/job-results.ts";
import { rawFileExists } from "../store/job-catalog.ts";
import { RunnerError, error } from "../errors.ts";
import { argument, assertJobId, assertRunId, jobPattern, natural, properties, timestamp } from "../value.ts";
import type { JobRunSummary, JobRunResult, JobSummary } from "../types.ts";
import { compareResults } from "./result-files.ts";
import { subscribeRecords } from "./subscription.ts";
import type { ListJobsOptions, ListRunResultsOptions, TimeRange } from "./types.ts";

function range(options: Record<string, unknown>): TimeRange {
  for (const field of ["from", "to"]) argument(options[field] === undefined || timestamp(options[field]));
  const from = options.from === undefined ? undefined : new Date(options.from as string).toISOString();
  const to = options.to === undefined ? undefined : new Date(options.to as string).toISOString();
  argument(!from || !to || from < to);
  return { from, to };
}
function inRange(at: string, filter: TimeRange): boolean { return (!filter.from || at >= filter.from) && (!filter.to || at < filter.to); }
async function* published<TSummary extends JobRunSummary>(root: string, owner?: string): AsyncGenerator<[string, Map<string, JobRunResult<TSummary>>]> {
  if (owner !== undefined) {
    const result = await readJobResults<TSummary>(root, owner);
    if (result) yield [owner, result.rows];
    return;
  }
  const files = await jobResultFiles(root);
  for (const jobId of [...files.keys()].sort()) {
    const result = await readJobResults<TSummary>(root, jobId, files.get(jobId));
    if (!result) throw error("INVALID_DATA", "results");
    yield [jobId, result.rows];
  }
}
export function queries<TSummary extends JobRunSummary = JobRunSummary>(directory: string) {
  type Selection = Map<string, JobRunResult<TSummary>[]>;
  async function selected(input: Record<string, unknown>, includeDirectoryOwners: boolean): Promise<Selection> {
    const owner = input.jobId;
    if (owner !== undefined) assertJobId(owner);
    const dates = range(input);
    try {
      const root = await historyRoot(directory, false);
      if (!root) return new Map();
      const folder = includeDirectoryOwners ? await childDirectory(root, "jobs") : null;
      const names = folder ? await io.readdir(folder, { withFileTypes: true }) : [];
      const saved: Selection = new Map();
      for await (const [jobId, rows] of published<TSummary>(root, owner)) {
        saved.set(jobId, [...rows.values()].filter(row => inRange(row.startedAt, dates)));
      }
      for (const entry of names) {
        const { name } = entry;
        if (entry.isDirectory() && name.length <= 128 && jobPattern.test(name)
          && (owner === undefined || owner === name) && !saved.has(name)) saved.set(name, []);
      }
      return saved;
    } catch (cause) { throw RunnerError.is(cause) ? cause : error("IO_FAILED", "results", cause); }
  }
  return {
    async listJobs(options: ListJobsOptions = {}) {
      argument(arguments.length <= 1);
      const saved = await selected(properties(options, ["jobId", "from", "to"]), true), jobs: JobSummary<TSummary>[] = [];
      for (const [jobId, rows] of saved) {
        const job: JobSummary<TSummary> = { jobId, runCount: 0, latestResult: null, updatedAt: null };
        for (const row of rows) {
          job.runCount++;
          if (!job.latestResult || compareResults(row, job.latestResult) > 0) { job.latestResult = row; job.updatedAt = row.endedAt; }
          if (!natural(job.runCount)) throw error("INVALID_DATA", "results");
        }
        jobs.push(job);
      }
      return jobs.sort((a, b) => a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0);
    },
    async listRunResults(options: ListRunResultsOptions = {}) {
      argument(arguments.length <= 1);
      return [...(await selected(properties(options, ["jobId", "from", "to"]), false)).values()].flat().sort((a, b) => compareResults(b, a));
    },
    async getRunResult(runId: string) {
      argument(arguments.length === 1); assertRunId(runId);
      try {
        const root = await historyRoot(directory, false);
        if (!root) return null;
        // The raw file names the owning Job, so a row whose Job directory holds it wins at once. Rows without one
        // are orphans: a single orphan is returned as is, several (same runId in several Jobs) are ambiguous.
        const orphans: JobRunResult<TSummary>[] = [];
        for await (const [jobId, rows] of published<TSummary>(root)) {
          const result = rows.get(runId);
          if (!result) continue;
          if (await rawFileExists(root, jobId, runId)) return result;
          orphans.push(result);
        }
        if (orphans.length > 1) throw error("INVALID_DATA", "results");
        return orphans[0] ?? null;
      } catch (cause) { throw RunnerError.is(cause) ? cause : error("IO_FAILED", "results", cause); }
    },
    subscribeRecords(input: { runId: string; signal: AbortSignal }) {
      argument(arguments.length === 1);
      return subscribeRecords(directory, input);
    },
  };
}
