/** Job-specific failure classification and jobStarted wrapping. */
import { RunnerError } from "../errors.ts";
import type { RunFailure } from "../types.ts";

export function runError(cause: unknown, runId: string | undefined, jobStarted: boolean, jobId?: string): RunnerError {
  return RunnerError.is(cause)
    ? new RunnerError(cause.code, cause.phase, { cause, jobId: jobId ?? cause.jobId, runId, jobStarted })
    : new RunnerError("IO_FAILED", "execution", { cause, jobId, runId, jobStarted });
}
export function failure(code: RunFailure["errorCode"]): RunFailure {
  const message = { JOB_FAILED: "The job failed.", RECORDING_FAILED: "The job records could not be saved." }[code];
  return { errorCode: code, errorMessage: message };
}
