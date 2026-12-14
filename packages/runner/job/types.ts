import type { JobRecord } from "./record-schema.ts";
import type { Logger, JobSummary, JobRunResult, JobRunSummary, AuditSummaryService, ServiceDefinitions } from "../types.ts";
import type { JsonValue, SummarizeAudit } from "@lychee-tools/contract";

/** Runtime clients own disposal; dependency keys remain project-defined. */
export type JobClients = Readonly<Record<string, object>>;
/** Maintenance definitions may contain arbitrary unread metadata, including createClient. */
export type AuditSummaryServices = Readonly<Record<string, object | undefined>>;
type AuditSummaryMembers<T extends AuditSummaryServices> = {
  readonly [K in keyof T]: "summarizeAudit" extends keyof NonNullable<T[K]> ? AuditSummaryService : unknown;
};
export type ClientsOf<T extends ServiceDefinitions> = { readonly [K in keyof T]: Awaited<ReturnType<NonNullable<T[K]>["createClient"]>> };
export type SummaryOf<T extends AuditSummaryServices> = [string, ServiceDefinitions] extends [keyof T, T] ? JobRunSummary : {
  readonly [K in keyof T as NonNullable<T[K]> extends { readonly summarizeAudit: SummarizeAudit<JsonValue, never> } ? K : never]:
    NonNullable<T[K]> extends { readonly summarizeAudit: SummarizeAudit<infer R, never> } ? R : never;
};
export interface Job<TClients extends JobClients = Record<never, never>> {
  readonly jobId: string;
  // Function property deliberately enforces contravariance (method parameters are bivariant).
  readonly execute: (this: void, services: Readonly<TClients>, logger: Logger) => Promise<void>;
}
/** Only pure audit statistics are captured; client factories are ignored. */
export type RebuildJobResultsInput<TServices extends AuditSummaryServices = AuditSummaryServices> = {
  recordDirectory: string;
  services: TServices & AuditSummaryMembers<TServices> & Readonly<Record<string, AuditSummaryService | object | undefined>>;
};

export interface TimeRange { from?: string; to?: string }
export interface ListJobsOptions extends TimeRange { jobId?: string }
export type ListRunResultsOptions = ListJobsOptions;
export interface RebuildJobResultsOptions { jobId?: string }
// Empty registries and the unspecialized ServiceDefinitions can observe arbitrary history.
export type HistorySummary<S extends ServiceDefinitions> = S extends unknown
  ? keyof S extends never ? JobRunSummary : SummaryOf<S>
  : never;
type HistoryRecord<S extends ServiceDefinitions> = S extends unknown
  ? keyof S extends never ? JobRecord : JobRecord<S>
  : never;

export interface JobRunner<S extends ServiceDefinitions = ServiceDefinitions> {
  readonly run: (job: Job<ClientsOf<S>>) => Promise<JobRunResult<SummaryOf<S>>>;
  listJobs(options?: ListJobsOptions): Promise<JobSummary<HistorySummary<S>>[]>;
  listRunResults(options?: ListRunResultsOptions): Promise<JobRunResult<HistorySummary<S>>[]>;
  getRunResult(runId: string): Promise<JobRunResult<HistorySummary<S>> | null>;
  subscribeRecords(input: { runId: string; signal: AbortSignal }): AsyncIterable<HistoryRecord<S>>;
  rebuildJobResults(options?: RebuildJobResultsOptions): Promise<void>;
}
