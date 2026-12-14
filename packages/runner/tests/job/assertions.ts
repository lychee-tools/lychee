/** Test-only Job result and record assertions. */
import assert from "node:assert/strict";
import type { JobRunResult, JobRunSummary } from "../../index.ts";
import { readFile } from "node:fs/promises";
import { runFiles } from "../../store/catalog.ts";
import { fixtureWire, type TestJobRecord } from "../record-view.ts";
import { prefixRecords, runRecords } from "../fixtures.ts";
import type { ObservedJobs } from "../record-check.ts";
import { summarizeStorageAudit, summarizeLlmAudit } from "../fixtures/usage.ts";
import type { AuditEntry } from "@lychee-tools/contract";

export function jobResult<T extends JobRunSummary>(value: JobRunResult<T>): JobRunResult<T>;
export function jobResult<T extends JobRunSummary>(value: JobRunResult<T> | null): JobRunResult<T> | null;
export function jobResult<T extends JobRunSummary>(value: JobRunResult<T> | null): JobRunResult<T> | null {
  if (value === null) return null;
  assert.ok("jobId" in value);
  return value;
}
export function jobResults<T extends JobRunSummary>(values: JobRunResult<T>[]): JobRunResult<T>[] { return values.map(value => jobResult(value)); }
/** Observe only the currently saved complete prefix; tests must not wait forever for a live terminal. */
export async function readSavedPrefix(runner: ObservedJobs, directory: string, runId: string): Promise<TestJobRecord[]> {
  const file = (await runFiles(directory)).find(file => file.runId === runId);
  if (!file) return runRecords(runner, runId); // Exercise the public NOT_FOUND path.
  const bytes = await readFile(file.path);
  const count = bytes.reduce((count, byte) => count + Number(byte === 10), 0);
  const rows = await prefixRecords(runner, runId, Math.max(1, count));
  return rows.map(row => { assert.ok("runId" in row); return row; });
}
export async function prefixLogs(runner: ObservedJobs, directory: string, runId: string) {
  return (await readSavedPrefix(runner, directory, runId)).filter(record => record.type !== "job.start" && record.type !== "job.end");
}
export async function prefixFacts(runner: ObservedJobs, directory: string, runId: string) {
  const audits = (await readSavedPrefix(runner, directory, runId)).map(fixtureWire)
    .flatMap(row => row.type === "service.audit" && typeof row.event === "string" ? [{ event: row.event, payload: row.payload }] : []);
  async function* records() { yield* audits; }
  return { ...await summarizeLlmAudit(records() as AsyncIterable<AuditEntry>), ...await summarizeStorageAudit(records() as AsyncIterable<AuditEntry>) };
}
export async function liveRun(directory: string) {
  const files = await runFiles(directory);
  assert.equal(files.length, 1);
  return files[0];
}
export function jobFailure(value: JobRunResult | null) {
  assert.ok(value && "jobId" in value && value.status === "failed");
  return (({ errorCode, errorMessage }) => ({ code: errorCode, message: errorMessage }))(value);
}
