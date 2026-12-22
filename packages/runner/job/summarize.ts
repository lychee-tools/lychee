/** Validate the entire source/coverage first, then sequentially reread one finite, owner-filtered stream per service. */
import { lines, io, maxRecordLineBytes } from "../store/files.ts";
import { verifyPublishedFile, type RunFile } from "../store/catalog.ts";
import { RunnerError, error } from "../errors.ts";
import { copyJson } from "../value.ts";
import { validateAudit, type AuditValidator } from "../audit-definitions.ts";
import { freezeSchema } from "../schema.ts";
import { JobRecordValidator, scan } from "./records.ts";
import { summarizeAudits } from "../summarize-audits.ts";
import type { CapturedAuditServices } from "../service-definitions.ts";
import type { JobRunResult, JobRunSummary } from "../types.ts";
import type { AuditEntry } from "@lychee-tools/contract";
export async function pinSummarySource(source: RunFile, checkSource?: () => Promise<void>): Promise<() => Promise<void>> {
  async function contextual<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (cause) {
      const fault = RunnerError.is(cause) ? cause : error("IO_FAILED", "summary_source", cause);
      throw new RunnerError(fault.code, fault.phase, { cause, jobId: source.jobId, runId: source.runId });
    }
  }
  const initial = await contextual(async () => { await verifyPublishedFile(source); return io.lstat(source.path); });
  return () => contextual(async () => {
    await verifyPublishedFile(source); await checkSource?.();
    const now = await io.lstat(source.path);
    if (now.size !== initial.size || now.mtimeMs !== initial.mtimeMs || now.ctimeMs !== initial.ctimeMs) throw error("IO_FAILED", "summary_source");
  });
}
export async function summarize<TSummary extends JobRunSummary>(source: RunFile, services: CapturedAuditServices, checkSource?: () => Promise<void>): Promise<JobRunResult<TSummary> | null> {
  try {
    const check = await pinSummarySource(source, checkSource);
    // A reducer (including one that skips input) cannot bypass full source validation.
    const { result } = await scan(source, check, services);
    if (!result) return null;
    const summary = await summarizeAudits(services, (service, assertOpen) => records(source, service, services[service].validateAudit, check, assertOpen), check);
    return { ...result, summary: summary as TSummary };
  } catch (cause) {
    const fault = RunnerError.is(cause) ? cause : error("IO_FAILED", "summarize_run", cause);
    throw new RunnerError(fault.code, fault.phase, { cause, jobId: source.jobId, runId: source.runId });
  }
}
async function* records(source: RunFile, service: string, validate: AuditValidator, check: () => Promise<void>, assertOpen: () => void): AsyncGenerator<AuditEntry> {
  const validator: JobRecordValidator = new JobRecordValidator(source);
  await check();
  for await (const line of lines(source.path, maxRecordLineBytes)) {
    assertOpen();
    if ("partial" in line) throw error("INVALID_DATA", "records");
    const record: unknown = copyJson(JSON.parse(line.text), "INVALID_DATA", "records");
    validator.observe(record);
    if (record.type === "service.audit" && record.service === service) {
      validateAudit(validate, record, "INVALID_DATA");
      const { event, payload } = record;
      yield freezeSchema(payload === undefined ? { event } : { event, payload });
    }
  }
  if (!validator.isTerminal()) throw error("INVALID_DATA", "records");
  await check();
}
