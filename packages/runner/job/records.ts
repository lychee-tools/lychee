/** One incremental Job lifecycle/relationship validator for scans, rebuilds and subscriptions. */
import { lines, maxRecordLineBytes } from "../store/files.ts";
import { verifyPublishedFile, type RunFile } from "../store/catalog.ts";
import { RunnerError, error, withCleanup } from "../errors.ts";
import { validateAudit } from "../audit-definitions.ts";
import type { CapturedAuditServices } from "../service-definitions.ts";
import { copyJson } from "../value.ts";
import { checkCapturedJobRecordEnvelope, type JobRecord } from "./record-schema.ts";
import { FactsAccumulator } from "../facts.ts";
import { resultTimestamp } from "../result-fields.ts";
import type { JobLogCounts, JobRunResult, JobStatus } from "../types.ts";
type JobTerminal = Omit<JobRunResult, "summary" | keyof JobStatus> & JobStatus;

type Identity = { runId: string; jobId: string };
function valid(ok: unknown): asserts ok { if (!ok) throw error("INVALID_DATA", "records"); }

export class JobRecordValidator {
  private sequence = 0;
  private startedAt?: string;
  private terminal: JobTerminal | null = null;
  private readonly logCounts: JobLogCounts = { info: 0, warning: 0, error: 0 };
  private readonly facts = new FactsAccumulator();
  private readonly identity: Identity;
  private readonly recordPhase: string;
  constructor(identity: Identity, recordPhase = "records") {
    this.identity = { runId: identity.runId, jobId: identity.jobId };
    this.recordPhase = recordPhase;
  }

  observe(record: unknown): asserts record is JobRecord {
    // IO captures JSON before this internal relational boundary.
    if (!checkCapturedJobRecordEnvelope(record)) throw error("INVALID_DATA", this.recordPhase);
    valid(!this.terminal && record.runId === this.identity.runId && record.sequence === this.sequence + 1);
    if (!this.sequence) {
      valid(record.type === "job.start" && record.jobId === this.identity.jobId);
      this.startedAt = resultTimestamp(record.at);
    } else valid(record.type !== "job.start");
    if (record.type === "service.audit") this.facts.observe(record);
    if (record.type === "job.log") this.logCounts[record.level]++;
    if (record.type === "job.end") {
      const result: JobTerminal = {
        type: "run.result", ...this.identity, startedAt: this.startedAt!, endedAt: resultTimestamp(record.at),
        logCounts: { ...this.logCounts },
        ...(record.status === "completed" ? { status: "completed" } : {
          status: "failed", errorCode: record.errorCode, errorMessage: record.errorMessage,
        }),
      };
      this.terminal = result;
    }
    this.sequence++;
  }
  validatePrefix(): void { valid(this.sequence > 0); }
  isTerminal(): boolean { return this.terminal !== null; }
  result(): JobTerminal | null { return this.terminal; }
}

/** Read-only full source validation. Crash residual bytes are retained and never interpreted as facts. */
export async function scan(source: RunFile, checkDescriptor?: () => Promise<void>, registered?: CapturedAuditServices): Promise<{ result: JobTerminal | null }> {
  const validator: JobRecordValidator = new JobRecordValidator(source);
  const check = async () => { await verifyPublishedFile(source); await checkDescriptor?.(); };
  try {
    // Preserve discovery/writer identity across the gap before lines() takes its own scan-local pin.
    await check();
    return await withCleanup(async () => {
      for await (const line of lines(source.path, maxRecordLineBytes)) {
        if ("partial" in line) { valid(!validator.isTerminal()); continue; }
        let record: unknown;
        try { record = copyJson(JSON.parse(line.text), "INVALID_DATA", "records"); }
        catch (cause) { throw RunnerError.is(cause) ? cause : error("INVALID_DATA", "records", cause); }
        validator.observe(record);
        if (registered && record.type === "service.audit") validateAudit(registered[record.service]?.validateAudit, record, "INVALID_DATA");
      }
      validator.validatePrefix();
      return { result: validator.result() };
    }, check);
  } catch (cause) {
    const fault = RunnerError.is(cause) ? cause : error("IO_FAILED", "read", cause);
    throw new RunnerError(fault.code, fault.phase, { cause: fault, runId: source.runId, jobId: source.jobId });
  }
}
