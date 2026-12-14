/** Closed persisted Job results. Validation never reads or re-derives source history. */
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import { copyJson, jobPattern } from "../value.ts";
import { closed, freezeSchema, identity, natural, nonempty } from "../schema.ts";
import { canonical, resultFields, resultSummary, resultTime } from "../result-fields.ts";
import { summaryIsSafe } from "../result-summary.ts";
import type { JobRunResult, JobSummary } from "../types.ts";
export type { JobRunResult } from "../types.ts";

export const jobIdSchema = Type.String({ maxLength: 128, pattern: jobPattern.source });
export const jobCompletedFields = { status: Type.Literal("completed") };
export const jobFailedFields = { status: Type.Literal("failed"), errorCode: Type.Enum(["JOB_FAILED", "RECORDING_FAILED"]), errorMessage: nonempty };
const job = { ...resultFields, jobId: jobIdSchema, runId: identity,
  logCounts: Type.Object({ info: natural, warning: natural, error: natural }, closed), summary: resultSummary };
export const jobRunResultSchema = freezeSchema(Type.Union([
  Type.Object({ ...job, ...jobCompletedFields }, closed),
  Type.Object({ ...job, ...jobFailedFields }, closed),
]));
export const jobSummarySchema = freezeSchema(Type.Object({ jobId: jobIdSchema, runCount: natural,
  latestResult: Type.Union([jobRunResultSchema, Type.Null()]), updatedAt: Type.Union([resultTime, Type.Null()]) }, closed));
const result = Compile(jobRunResultSchema), jobSummary = Compile(jobSummarySchema);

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
