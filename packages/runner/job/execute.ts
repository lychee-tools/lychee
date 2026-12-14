import { isProxy } from "node:util/types";
import { acquireJobLock, type JobLock } from "./lock.ts";
import { historyRoot } from "../store/root.ts";
import { RunnerError, error } from "../errors.ts";
import { failure, runError } from "./errors.ts";
import { diagnostic } from "../diagnostic.ts";
import { argument, assertJobId } from "../value.ts";
import { Writer } from "./writer.ts";
import { bindServices } from "./services.ts";
import { summarize, pinSummarySource } from "./summarize.ts";
import { createWithRunId } from "../store/allocation.ts";
import { appendJobResult } from "./result-files.ts";
import { admitJob } from "./catalog.ts";
import type { Job, JobClients } from "./types.ts";
import type { CapturedServices } from "../service-definitions.ts";
import type { JobRunSummary, JobRunResult, LogPayload, RunFailure } from "../types.ts";

export async function execute<TClients extends JobClients, TSummary extends JobRunSummary>(options: { recordDirectory: string; services: CapturedServices }, job: Job<TClients>, argumentCount: number): Promise<JobRunResult<TSummary>> {
  let release: JobLock | undefined, writer: Writer | undefined, runId: string | undefined, owner: string | undefined;
  let jobStarted = false, caught: unknown, failed = false, result: JobRunResult<TSummary> | undefined;
  let jobFailed = false, jobError: unknown, jobDiagnostic: LogPayload | undefined;
  const cleanupErrors: unknown[] = [];
  function cleanupFailure(cause: unknown): void {
    if (!failed) { caught = cause; failed = true; }
    else if (cause !== caught && !cleanupErrors.includes(cause)) cleanupErrors.push(cause);
  }
  try {
    argument(argumentCount === 1);
    argument(job && typeof job === "object" && !isProxy(job) && [Object.prototype, null].includes(Object.getPrototypeOf(job)));
    const identity = Object.getOwnPropertyDescriptor(job, "jobId"), implementation = Object.getOwnPropertyDescriptor(job, "execute");
    // Only required members participate in admission; metadata is neither enumerated nor read.
    for (const field of [identity, implementation]) argument(field === undefined || field.enumerable && "value" in field);
    const capturedJobId: unknown = identity?.value;
    assertJobId(capturedJobId); owner = capturedJobId;
    argument(typeof implementation?.value === "function");
    const invoke = implementation.value as Job<TClients>["execute"];
    const root = (await historyRoot(options.recordDirectory, true))!;
    release = await acquireJobLock(root);
    await admitJob(root, capturedJobId);
    await release.check();
    writer = await createWithRunId(root, async newRunId => {
      runId = newRunId;
      // Retain the descriptor even if the short lease's final check/release fails after publication.
      writer = await Writer.create(root, capturedJobId, newRunId);
      return writer;
    }, "job");
    runId = writer.runId;
    await release.check();
    await writer.verifySource();
    const bound = await bindServices<TClients>(options, writer);
    let reason: RunFailure | undefined;
    jobStarted = true;
    try {
      await Reflect.apply(invoke, undefined, [bound.services, bound.logger]);
    } catch (cause) {
      // Capture the original failure before publication can invoke caller-owned handlers.
      jobDiagnostic = diagnostic(cause);
      reason = failure("JOB_FAILED"); jobFailed = true; jobError = cause;
    } finally { bound.stop(); }
    const failures = await bound.close();
    if (failures.length) {
      const captured = diagnostic(new AggregateError(failures, "Client disposal failed."));
      cleanupErrors.push(captured); // Retain every cleanup cause if recording or result publication later fails.
      reason ??= failure("JOB_FAILED");
      await writer.runnerLog("service.dispose_failed", captured);
    }
    writer.stop();
    await writer.drain();
    await release.check();
    const recordingFailure = writer.recordingFailure;
    if (recordingFailure) reason = failure("RECORDING_FAILED");
    if (reason) {
      if (jobFailed && (!recordingFailure || jobError !== recordingFailure)) await writer.append({ type: "runner.log", level: "error", event: "job.execution_failed", payload: jobDiagnostic });
      if (recordingFailure) await writer.append({ type: "runner.log", level: "error", event: "records.save_failed", payload: recordingFailure.diagnostic });
      await writer.append({ type: "job.end", status: "failed", ...reason });
    } else {
      await writer.append({ type: "job.end", status: "completed" });
    }
    const checkSummarySource = await pinSummarySource(writer.source, () => writer!.verifySource());
    const terminal = await summarize<TSummary>(writer.source, options.services, checkSummarySource);
    if (!terminal || terminal.status !== (reason ? "failed" : "completed")) throw error("INVALID_DATA", "records");
    result = terminal;
    await release.check();
    await appendJobResult(root, result, checkSummarySource);
  } catch (cause) { caught = cause; failed = true; }
  finally {
    writer?.stop();
    if (writer) {
      try { await writer.drain(); } catch (cause) { cleanupFailure(cause); }
      try { await writer.close(); } catch (cause) { cleanupFailure(cause); }
    }
    if (release) {
      try { await release(); } catch (cause) { cleanupFailure(error("IO_FAILED", "unlock", cause)); }
    }
  }
  if (failed) {
    const fault = runError(caught, runId, jobStarted, owner), related: unknown[] = [];
    const retain = (cause: unknown) => { if (cause !== caught && !related.includes(cause)) related.push(cause); };
    if (jobFailed) retain(jobDiagnostic);
    if (writer?.recordingFailure) retain(writer.recordingFailure);
    if (writer?.unrecordedFailure) retain(writer.unrecordedFailure.diagnostic);
    for (const cause of cleanupErrors) retain(cause);
    if (related.length) throw new RunnerError(fault.code, fault.phase, {
      jobId: owner, runId, jobStarted, cause: new AggregateError([caught, ...related], "Multiple errors occurred while running the job and saving its records."),
    });
    throw fault;
  }
  return result!;
}
