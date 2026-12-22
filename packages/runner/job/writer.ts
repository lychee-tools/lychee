import { clock } from "../clock.ts";
import { stringifyJson } from "../json.ts";
import { constants, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { childDirectory, hasCode, io, privateStat, sameFile, syncDirectory, writeBytes } from "../store/files.ts";
import { verifyPublishedFile, type PublishedFile, type RunFile } from "../store/catalog.ts";
import { RunnerError, error, withCleanup } from "../errors.ts";
import { runError } from "./errors.ts";
import { FactsAccumulator } from "../facts.ts";
import { argument, captureJsonObjectPayload, copyJson, nonempty, object, properties } from "../value.ts";
import { checkCapturedJobRecordEnvelope, type JobRecord } from "./record-schema.ts";
import type { AuditEntry, JsonValue } from "@lychee-tools/contract";
import type { LogPayload } from "../types.ts";
import { captureAuditEntry } from "../audit.ts";
import { validateAudit, type AuditValidator } from "../audit-definitions.ts";

type Payload<Entry = JobRecord> = Entry extends JobRecord ? Omit<Entry, "runId" | "sequence" | "at"> : never;

/** Capture and validate every append before admitting the corresponding side effect. */
export class Writer {
  readonly jobId: string;
  readonly runId: string;
  readonly path: string;
  private handle!: FileHandle;
  private published!: RunFile;
  private sequence = 0;
  private ended = false;
  private readonly facts = new FactsAccumulator();
  private tail: Promise<void> = Promise.resolve();
  private accepting = true;
  ioFailure?: RunnerError;
  recordingFailure?: RunnerError;
  /** First immutable client diagnostic that could not be saved; retained only for error fallback. */
  unrecordedFailure?: { diagnostic: JsonValue };

  private constructor(jobId: string, runId: string, path: string) {
    this.jobId = jobId; this.runId = runId; this.path = path;
  }
  fault(cause: unknown): RunnerError { return runError(cause, this.runId, true, this.jobId); }
  get source(): RunFile { return this.published; }
  /** The actual writer fd, published name and parent remain one source across every ACK/readback. */
  private async verifyFile(file: PublishedFile): Promise<void> {
    try {
      const opened = await io.stat(this.handle);
      if (!sameFile(opened, file.identity)) throw error("IO_FAILED", "identity");
      await verifyPublishedFile(file);
      privateStat(opened, false);
    } catch (cause) { throw RunnerError.is(cause) ? cause : error("IO_FAILED", "identity", cause); }
  }
  async verifySource(): Promise<void> { await this.verifyFile(this.published); }
  private encode(payload: unknown, validate?: AuditValidator): Buffer {
    const captured = copyJson(properties(payload, ["type", "jobId", "status", "errorCode", "errorMessage", "level", "event", "payload", "service"]));
    argument(object(captured));
    const sequence = this.sequence + 1;
    const record: unknown = Object.assign(Object.create(null), captured, { runId: this.runId, sequence, at: clock.now() });
    argument(checkCapturedJobRecordEnvelope(record));
    argument(!this.ended && (sequence === 1 ? record.type === "job.start" : record.type !== "job.start"));
    if (record.type === "service.audit") {
      validateAudit(validate, record, "INVALID_ARGUMENT");
      if (this.recordingFailure && !this.facts.hasCall(record)) throw this.recordingFailure;
    }
    const bytes = Buffer.from(`${stringifyJson(record)}\n`);
    argument(bytes.length <= 100_000_001);
    if (record.type === "service.audit") this.facts.observe(record);
    this.sequence = sequence;
    this.ended = record.type === "job.end";
    return bytes;
  }
  static async create(root: string, jobId: string, runId: string): Promise<Writer> {
    const writer = new Writer(jobId, runId, join(root, "jobs", jobId, `${runId}.jsonl`));
    let temporary: string | undefined, parentIdentity: Stats | undefined, createdIdentity: Stats | undefined;
    let opened = false;
    try {
      const jobs = (await childDirectory(root, "jobs", true))!;
      const directory = (await childDirectory(jobs, jobId, true))!;
      const path = join(directory, `${runId}.jsonl`);
      try { await io.lstat(path); throw error("IO_FAILED", "start"); }
      catch (cause) { if (!hasCode(cause, "ENOENT")) throw cause; }
      parentIdentity = await io.lstat(directory); privateStat(parentIdentity, true);
      temporary = join(directory, `.${runId}.${randomUUID()}.tmp`);
      // Retain ownership as soon as O_EXCL succeeds, including when the later policy check fails.
      writer.handle = await io.open(temporary, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_EXCL
        | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      opened = true;
      const identity = createdIdentity = await io.stat(writer.handle);
      const pending: PublishedFile = { path: temporary, identity, parentIdentity };
      await writer.verifyFile(pending);
      await writeBytes(writer.handle, writer.encode({ type: "job.start", jobId }));
      await writer.verifyFile(pending);
      await io.rename(temporary, path);
      temporary = undefined;
      writer.published = { path, identity, parentIdentity, jobId, runId };
      await writer.verifySource();
      await syncDirectory(directory);
      await writer.verifySource();
      return writer;
    } catch (cause) {
      const failures: unknown[] = [cause];
      if (opened && temporary && parentIdentity) {
        try {
          // Cleanup permits our own policy-invalid inode, but never an unproved/replaced name.
          const owned = await io.stat(writer.handle), parent = await io.lstat(dirname(temporary));
          privateStat(parent, true);
          if (createdIdentity && !sameFile(owned, createdIdentity)) throw error("IO_FAILED", "start_cleanup_identity");
          if (!sameFile(parent, parentIdentity) || await io.realpath(dirname(temporary)) !== dirname(temporary)) throw error("IO_FAILED", "start_cleanup_identity");
          let named: Stats | undefined;
          try { named = await io.lstat(temporary); }
          catch (cleanup) { if (!hasCode(cleanup, "ENOENT")) throw cleanup; }
          if (named) {
            if (!sameFile(named, owned)) throw error("IO_FAILED", "start_cleanup_identity");
            await io.unlink(temporary);
          }
        } catch (cleanup) { failures.push(cleanup); }
      }
      if (opened) { try { await io.close(writer.handle); } catch (cleanup) { failures.push(cleanup); } }
      throw error("IO_FAILED", "start", failures.length === 1 ? cause : new AggregateError(failures, "Writing the start record and cleaning up both failed."));
    }
  }
  isOpen(): boolean { return this.accepting; }
  stop(): void { this.accepting = false; }
  private rejected(cause: RunnerError): Promise<void> {
    const promise = Promise.reject<void>(cause);
    void promise.catch(() => {});
    return promise;
  }
  info(event: string, payload?: LogPayload): Promise<void> { return this.log("info", event, payload, arguments.length); }
  warning(event: string, payload?: LogPayload): Promise<void> { return this.log("warning", event, payload, arguments.length); }
  error(event: string, payload?: LogPayload): Promise<void> { return this.log("error", event, payload, arguments.length); }
  private log(level: "info" | "warning" | "error", event: unknown, data: unknown, count: number): Promise<void> {
    if (!this.accepting) return this.rejected(this.fault(error("CONTEXT_CLOSED", "log")));
    if (this.ioFailure) return this.rejected(this.ioFailure);
    try {
      argument(count >= 1 && count <= 2 && nonempty(event));
      const captured = data === undefined ? undefined : captureJsonObjectPayload(data, "INVALID_ARGUMENT", "log");
      return this.append({ type: "job.log", level, event, ...(captured === undefined ? {} : { payload: captured }) });
    } catch (cause) {
      const fault = this.fault(cause instanceof RunnerError ? cause : error("INVALID_ARGUMENT", "log", cause));
      this.recordingFailure ??= fault;
      return this.rejected(fault);
    }
  }
  /** Runner infrastructure diagnostics are written as error-level runner.log records. */
  runnerLog(event: string, payload?: LogPayload): Promise<void> {
    if (!this.accepting) return this.rejected(this.fault(error("CONTEXT_CLOSED", "log")));
    if (this.ioFailure) return this.rejected(this.ioFailure);
    try { return this.append({ type: "runner.log", level: "error", event,
      ...(payload === undefined ? {} : { payload }) }); }
    catch (cause) {
      const fault = this.fault(cause instanceof RunnerError ? cause : error("INVALID_ARGUMENT", "log", cause));
      this.recordingFailure ??= fault;
      return this.rejected(fault);
    }
  }
  /** Full library records, including their callId and nested type fields, remain in payload. */
  audit(service: string, entry: AuditEntry, validate: AuditValidator): Promise<void> {
    return this.write({ type: "service.audit", service, ...captureAuditEntry(entry) }, validate);
  }
  /** Internal lifecycle writes remain available after closing the job context. */
  append(payload: Payload): Promise<void> { return this.write(payload); }
  private write(payload: unknown, validate?: AuditValidator): Promise<void> {
    const bytes = this.encode(payload, validate);
    const promise = this.tail.then(async () => {
      if (this.ioFailure) throw this.ioFailure;
      try {
        await this.verifySource();
        await writeBytes(this.handle, bytes);
        await this.verifySource();
      }
      catch (cause) {
        this.ioFailure = new RunnerError("IO_FAILED", "append", { cause, jobId: this.jobId, runId: this.runId, jobStarted: true });
        throw this.ioFailure;
      }
    });
    this.tail = promise.catch(() => {});
    return promise;
  }
  async drain(): Promise<void> { await this.tail; if (this.ioFailure) throw this.ioFailure; }
  async close(): Promise<void> {
    try {
      await withCleanup(() => this.verifySource(), () => withCleanup(() => io.close(this.handle), () => verifyPublishedFile(this.published)));
    } catch (cause) { throw error("IO_FAILED", "close", cause); }
  }
}
