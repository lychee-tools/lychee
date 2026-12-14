/** Shared Runner public types; execution capabilities live with their model. */
import type { JsonValue, Operation, Service, SummarizeAudit } from "@lychee-tools/contract";
/** Job result root: an open Service-name mapping; each individual statistic remains any JSON value. */
export type JobRunSummary = { [service: string]: JsonValue };
export type LogLevel = "info" | "warning" | "error";
export type JobLogCounts = Record<LogLevel, number>;
export type LogPayload = { [key: string]: JsonValue };
/** Awaited, identity-bound safe-JSON object logs. Method choice determines the level. */
export interface Logger {
  readonly info: (event: string, payload?: LogPayload) => Promise<void>;
  readonly warning: (event: string, payload?: LogPayload) => Promise<void>;
  readonly error: (event: string, payload?: LogPayload) => Promise<void>;
}
export interface AuditSummaryService {
  readonly summarizeAudit?: SummarizeAudit<JsonValue, never>;
}
// The registry accepts narrower summary inputs; the definition itself retains its actual entry type.
export type ServiceDefinitions = Readonly<Record<string, Pick<Service<object>, "description" | "createClient"> & AuditSummaryService & {
  readonly operations?: Readonly<Record<string, Operation | undefined>>;
}>>;
export type RunFailure = { errorCode: "JOB_FAILED" | "RECORDING_FAILED"; errorMessage: string };
export type JobStatus = { status: "completed"; errorCode?: never; errorMessage?: never } | ({ status: "failed" } & RunFailure);
export interface RunResultFields {
  type: "run.result";
  startedAt: string;
  endedAt: string;
}
/** JSON-only Service mapping; runtime validation certifies the root container and JSON, not project metrics. */
export type JobRunResult<TSummary extends JobRunSummary = JobRunSummary> = RunResultFields & {
  jobId: string; runId: string; logCounts: JobLogCounts; summary: TSummary;
} & JobStatus;
export interface JobSummary<TSummary extends JobRunSummary = JobRunSummary> {
  jobId: string;
  runCount: number;
  latestResult: JobRunResult<TSummary> | null;
  updatedAt: string | null;
}
export type RunnerErrorCode =
  | "INVALID_ARGUMENT" | "RUN_BUSY"
  | "INVALID_DATA" | "IO_FAILED" | "CONTEXT_CLOSED" | "NOT_FOUND";
