/** Closed persisted Job results. Validation never reads or re-derives source history. */
import { compileSchema } from "../compile-schema.ts";
import { copyJson, jobPattern } from "../value.ts";
import { closed, freezeSchema, identity, natural, nonempty } from "../schema.ts";
import { canonical, resultFields, resultSummary, resultTime } from "../result-fields.ts";
import { summaryIsSafe } from "../result-summary.ts";
import type { JobRunResult, JobSummary } from "../types.ts";
export type { JobRunResult } from "../types.ts";

export const jobIdSchema = { type: "string", maxLength: 128, pattern: jobPattern.source } as const;
export const jobCompletedFields = { status: { type: "string", const: "completed" } as const };
export const jobFailedFields = { status: { type: "string", const: "failed" } as const, errorCode: { enum: ["JOB_FAILED", "RECORDING_FAILED"] } as const, errorMessage: nonempty };
const job = { ...resultFields, jobId: jobIdSchema, runId: identity,
  logCounts: { type: "object", required: ["info", "warning", "error"], properties: { info: natural, warning: natural, error: natural }, ...closed } as const, summary: resultSummary };
export const jobRunResultSchema = freezeSchema({ anyOf: [
  { type: "object", required: ["type", "startedAt", "endedAt", "jobId", "runId", "logCounts", "summary", "status"], properties: { ...job, ...jobCompletedFields }, ...closed },
  { type: "object", required: ["type", "startedAt", "endedAt", "jobId", "runId", "logCounts", "summary", "status", "errorCode", "errorMessage"], properties: { ...job, ...jobFailedFields }, ...closed },
] } as const);
export const jobSummarySchema = freezeSchema({ type: "object", required: ["jobId", "runCount", "latestResult", "updatedAt"], properties: { jobId: jobIdSchema, runCount: natural,
  latestResult: { anyOf: [jobRunResultSchema, { type: "null" }] }, updatedAt: { anyOf: [resultTime, { type: "null" }] } }, ...closed } as const);
const result = compileSchema(jobRunResultSchema), jobSummary = compileSchema(jobSummarySchema);

/** Safe unknown boundary: no caller accessors/proxies execute and no input is normalized or mutated. */
export function checkJobRunResult(value: unknown): value is JobRunResult {
  try {
    const captured: unknown = copyJson(value, "INVALID_DATA", "results");
    return result.Check(captured) && canonical(captured.startedAt) && canonical(captured.endedAt) && summaryIsSafe(captured.summary);
  } catch { return false; }
}
export function checkJobSummary(value: unknown): value is JobSummary {
  try {
    const captured: unknown = copyJson(value, "INVALID_DATA", "results");
    if (!jobSummary.Check(captured)) return false;
    if (!captured.runCount) return captured.latestResult === null && captured.updatedAt === null;
    return captured.latestResult !== null && checkJobRunResult(captured.latestResult) && captured.latestResult.jobId === captured.jobId
      && captured.updatedAt === captured.latestResult.endedAt;
  } catch { return false; }
}
