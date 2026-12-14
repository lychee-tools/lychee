/** Explicit read-only source validation and deterministic result replacement under jobs.lock. */
import { acquireJobLock, type JobLock } from "./lock.ts";
import { historyRoot } from "../store/root.ts";
import { RunnerError, error, withCleanup } from "../errors.ts";
import { argument, assertJobId, properties } from "../value.ts";
import { discoverJobs } from "../store/job-catalog.ts";
import { jobDirectoryNames, verifyPublishedFile } from "../store/catalog.ts";
import { summarize, pinSummarySource } from "./summarize.ts";
import { compareResults, replaceJobResults } from "./result-files.ts";
import type { RebuildJobResultsOptions } from "./types.ts";
import type { CapturedAuditServices } from "../service-definitions.ts";
import type { JobRunResult, JobRunSummary } from "../types.ts";

export async function rebuildJobResults<TSummary extends JobRunSummary>(directory: string, services: CapturedAuditServices, options: RebuildJobResultsOptions, argumentCount: number): Promise<void> {
  argument(argumentCount <= 1);
  const input = properties(options, ["jobId"]);
  if (input.jobId !== undefined) assertJobId(input.jobId);
  const requested = input.jobId as string | undefined;
  let release: JobLock | undefined;
  try {
    await withCleanup(async () => {
      const root = await historyRoot(directory, false);
      if (!root) {
        if (requested !== undefined) throw new RunnerError("NOT_FOUND", "rebuild_job_results", { jobId: requested });
        return;
      }
      release = await acquireJobLock(root);
      // Old result contents never gate repair; only safe basename discovery is used here.
      const catalog = await discoverJobs(root);
      // Known Jobs are the union of jobs/ directory names and result files. A named Job must be known; nothing is published otherwise.
      const known = new Set([...catalog.owners, ...await jobDirectoryNames(root)]);
      if (requested !== undefined && !known.has(requested)) throw new RunnerError("NOT_FOUND", "rebuild_job_results", { jobId: requested });
      const owners = requested === undefined ? [...known] : [requested];
      for (const owner of owners) {
        const rows: JobRunResult<TSummary>[] = [], sources = [...catalog.files.values()].filter(file => file.jobId === owner);
        const sourceChecks: Array<() => Promise<void>> = [];
        for (const file of sources) {
          const check = await pinSummarySource(file); sourceChecks.push(check);
          const result = await summarize<TSummary>(file, services, check);
          if (result) rows.push(result);
        }
        const checkSources = async () => {
          await release!.check();
          for (const [index, source] of sources.entries()) {
            try { await verifyPublishedFile(source); await sourceChecks[index](); }
            catch (cause) { throw new RunnerError("IO_FAILED", "identity", { cause, jobId: source.jobId, runId: source.runId }); }
          }
        };
        await checkSources();
        // The guard also runs after derived temporary IO, immediately before atomic publication.
        await replaceJobResults(root, owner, rows.sort(compareResults), checkSources);
      }
    }, async () => {
      if (release) await release().catch(cause => { throw error("IO_FAILED", "unlock", cause); });
    });
  } catch (cause) { throw RunnerError.is(cause) ? cause : error("IO_FAILED", "rebuild_job_results", cause); }
}
