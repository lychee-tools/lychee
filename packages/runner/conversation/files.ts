/** Private conversation JSONL IO. Mutations are serialized, validated as a group, and acknowledged after fsync. */
import { constants, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { childDirectory, checkRecordFile, hasCode, io, lines, maxRecordLineBytes, openPrivate, recordFileStat, syncDirectory, writeBytes } from "../store/files.ts";
import { resultFolder } from "../store/result-paths.ts";
import { error, RunnerError, withCleanup } from "../errors.ts";
import { checkCapturedConversationRecord, checkConversationRecord, type ConversationRecord as RunRecord } from "./contracts.ts";
import { conversationJson } from "./json.ts";
import { clock } from "../clock.ts";
import { stringifyJson } from "../json.ts";
import { ConversationState, type ConversationPayload, type ToolArgumentAdmission } from "./state.ts";
import { captureSignal, isAborted } from "../signal.ts";
import { appendConversationResults, conversationResultHeader, resultDiagnostic, type ConversationResultLine } from "./result-files.ts";
import { validateAudit } from "../audit-definitions.ts";
import { summarizeTurn, type TurnSummaryInput } from "./turn-summary.ts";
import type { CapturedAuditServices } from "../service-definitions.ts";
import type { ConversationRunResult } from "./types.ts";

const recordTree = { nodes: 1_000_000, depth: 256 };
/** Capture bounds the payload; the complete envelope also includes new metadata nodes.
 * Count without another capture/allocation of the tree, preserving the old full-record cap.
 */
function checkEnvelopeNodes(value: unknown): void {
  let nodes = 0;
  function visit(value: unknown) {
    if (++nodes > recordTree.nodes) throw error("INVALID_ARGUMENT", "conversation.record_nodes");
    if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) visit(value[i]); }
    else if (value && typeof value === "object") for (const key of Object.keys(value)) visit((value as Record<string, unknown>)[key]);
  }
  visit(value);
}
function serializeRecord(value: RunRecord): string {
  const text = stringifyJson(value);
  if (Buffer.byteLength(text) > maxRecordLineBytes) throw error("INVALID_ARGUMENT", "conversation.record_size");
  return text;
}
function identical(a: Stats, b: Stats): boolean { return a.dev === b.dev && a.ino === b.ino; }
function unchanged(a: Stats, b: Stats): boolean { return identical(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs; }
type TurnSummaryFault = { turnSequence: number; cause: unknown };
type ConversationScan = {
  state: ConversationState; bytes: number; partial: boolean; identity: Stats; results: ConversationResultLine[];
  services: CapturedAuditServices;
  firstTurnSummaryFault?: TurnSummaryFault;
};
function summaryFailure(turn: TurnSummaryInput, cause: unknown): TurnSummaryFault {
  return { turnSequence: turn.terminal.turnSequence, cause };
}
/** Execution loads retain state only; explicit rebuild opts into the derived row collection.
 * Cancellation is an AbortError, not a persistent file fault. No partial scan is published.
 */
export async function readConversation(path: string, conversationId: string,
  options: { collectResults?: boolean; signal?: AbortSignal; services: CapturedAuditServices }): Promise<ConversationScan> {
  const { services, collectResults } = options;
  const state = new ConversationState(conversationId, services), results: ConversationResultLine[] = [];
  let firstTurnSummaryFault: TurnSummaryFault | undefined;
  const signal = options.signal === undefined ? undefined : captureSignal(options.signal, "conversation.signal");
  const aborted = new DOMException("Conversation read cancelled.", "AbortError");
  const checkSignal = () => { if (signal && isAborted(signal)) throw aborted; };
  let yieldedAt = performance.now();
  async function checkpoint() {
    checkSignal();
    // Promise-only iteration can starve timers/cancellation with cached or mocked IO.
    if (performance.now() - yieldedAt >= 8) { await setImmediate(); checkSignal(); yieldedAt = performance.now(); }
  }
  try {
    checkSignal(); const identity = await recordFileStat(path);
    let bytes = 0, partial = false;
    for await (const line of lines(path, maxRecordLineBytes, checkpoint)) {
      checkSignal();
      if ("partial" in line) { partial = true; continue; }
      let value: unknown;
      try { value = conversationJson(JSON.parse(line.text), maxRecordLineBytes, "INVALID_DATA", recordTree); }
      catch (cause) { throw error("INVALID_DATA", "conversation.records", cause); }
      if (!checkCapturedConversationRecord(value)) throw error("INVALID_DATA", "conversation.records");
      if (collectResults && value.type === "service.audit") {
        validateAudit(Object.hasOwn(services, value.service) ? services[value.service].validateAudit : undefined, value, "INVALID_DATA");
      }
      const completed = state.observe(value); bytes = line.endOffset;
      if (collectResults && state.sequence === 1) results.push(conversationResultHeader(conversationId, state.createdAt));
      if (completed && !firstTurnSummaryFault) {
        try {
          const result = await summarizeTurn(services, completed);
          if (collectResults) results.push(result);
        } catch (cause) {
          firstTurnSummaryFault = summaryFailure(completed, cause);
          if (collectResults) throw new RunnerError("INVALID_DATA", "conversation.summary_usage", {
            conversationId, turnSequence: completed.terminal.turnSequence, cause,
          });
        }
      }
    }
    checkSignal(); state.validateHeader();
    const current = await recordFileStat(path); checkSignal();
    if (!unchanged(identity, current)) throw error("IO_FAILED", "conversation.read");
    return { state, bytes, partial, identity, results, services, firstTurnSummaryFault };
  } catch (cause) {
    if (cause === aborted || RunnerError.is(cause) && cause.phase === "conversation.summary_usage") throw cause;
    throw new RunnerError(RunnerError.is(cause) ? cause.code : "IO_FAILED", "conversation.read", { conversationId, turnSequence: state.active?.turnSequence, cause });
  }
}
export class ConversationFile {
  readonly path: string;
  state: ConversationState;
  fault?: RunnerError;
  /** Independent derived persistence diagnostic; never disables source recording or business execution. */
  resultFault?: RunnerError;
  private bytes: number;
  private identity: Stats;
  private partial: boolean;
  private tail: Promise<void> = Promise.resolve();
  private readonly guard: () => Promise<void>;
  private firstTurnSummaryFault?: TurnSummaryFault;
  private readonly services: CapturedAuditServices;
  constructor(path: string, scan: ConversationScan, guard: () => Promise<void>) {
    this.path = path; this.state = scan.state; this.bytes = scan.bytes; this.identity = scan.identity; this.partial = scan.partial;
    this.guard = guard; this.services = scan.services; this.firstTurnSummaryFault = scan.firstTurnSummaryFault;
  }
  static async create(root: string, conversationId: string, guard: () => Promise<void>, services: CapturedAuditServices): Promise<ConversationFile> {
    const state = new ConversationState(conversationId, services), row: RunRecord = { conversationId, sequence: 1, at: clock.now(), type: "conversation.info" };
    if (!checkConversationRecord(row)) throw error("INVALID_ARGUMENT", "conversation.create");
    const serialized = serializeRecord(row); state.observe(row, { live: true });
    let handle: FileHandle | undefined, temporary: string | undefined;
    try {
      await guard();
      // A surviving derived collection occupies this creation target too. Reject before publishing
      // a new identity, otherwise a failed create could make orphaned historical totals live again.
      const resultsFolder = await resultFolder(root, "conversations");
      if (resultsFolder) {
        try { await io.lstat(join(resultsFolder, `${conversationId}.jsonl`)); throw error("IO_FAILED", "conversation.create"); }
        catch (cause) { if (!hasCode(cause, "ENOENT")) throw cause; }
      }
      const directory = (await childDirectory(root, "conversations", true))!;
      const path = join(directory, `${conversationId}.jsonl`);
      try { await io.lstat(path); throw error("IO_FAILED", "conversation.create"); }
      catch (cause) { if (!hasCode(cause, "ENOENT")) throw cause; }
      temporary = join(directory, `.${conversationId}.${randomUUID()}.tmp`);
      handle = await openPrivate(temporary, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_EXCL);
      const bytes = Buffer.from(serialized + "\n"); await writeBytes(handle, bytes);
      const identity = await handle.stat(); await io.close(handle); handle = undefined;
      await guard(); await io.rename(temporary, path); temporary = undefined; await syncDirectory(directory);
      await checkRecordFile(path); const published = await io.lstat(path);
      if (!identical(identity, published) || published.size !== bytes.length) throw error("IO_FAILED", "conversation.create");
      const header = [conversationResultHeader(conversationId, state.createdAt)];
      const file = new ConversationFile(path, { state, identity: published, bytes: bytes.length, partial: false, results: header, services }, guard);
      // Creation promises both publications, unlike independent derived append faults after execution.
      await appendConversationResults(root, conversationId, header);
      return file;
    } catch (cause) { throw new RunnerError(RunnerError.is(cause) ? cause.code : "IO_FAILED", "conversation.create", { conversationId, cause }); }
    finally { if (handle) await io.close(handle).catch(() => {}); if (temporary) await io.unlink(temporary).catch(() => {}); }
  }
  private async persistResults(rows: readonly ConversationResultLine[]): Promise<void> {
    if (this.resultFault) return;
    try {
      await this.guard();
      await appendConversationResults(dirname(dirname(this.path)), this.state.conversationId, rows);
    } catch (cause) { this.resultFault = resultDiagnostic(this.state.conversationId, cause,
      rows.find(row => row.type === "run.result")?.turnSequence); }
  }
  /** Every lifecycle decision and write shares this queue, including stop versus natural completion. */
  update<T>(operation: () => T | Promise<T>): Promise<T> {
    const pending = this.tail.then(() => { if (this.fault) throw this.fault; return operation(); });
    this.tail = pending.then(() => {}, () => {}); return pending;
  }
  private async open(): Promise<FileHandle> {
    await this.guard();
    if (await childDirectory(dirname(dirname(this.path)), "conversations") !== dirname(this.path)) throw error("IO_FAILED", "conversation.append");
    const handle = await openPrivate(this.path, constants.O_RDWR | constants.O_APPEND);
    try {
      const current = await handle.stat(), named = await io.lstat(this.path);
      if (!unchanged(current, this.identity) || !unchanged(current, named)
        || (!this.partial && current.size !== this.bytes)) throw error("IO_FAILED", "conversation.append");
      return handle;
    } catch (cause) { await io.close(handle).catch(() => {}); throw cause; }
  }
  async check(): Promise<void> {
    await this.guard(); await checkRecordFile(this.path);
    if (await childDirectory(dirname(dirname(this.path)), "conversations") !== dirname(this.path)) throw error("IO_FAILED", "conversation.read");
    const current = await io.lstat(this.path);
    if (!unchanged(current, this.identity) || current.size !== this.bytes) throw error("IO_FAILED", "conversation.read");
  }
  fail(cause: unknown): RunnerError {
    this.fault ??= new RunnerError("IO_FAILED", "conversation.append", { conversationId: this.state.conversationId,
      turnSequence: this.state.active?.turnSequence, cause });
    return this.fault;
  }
  /** Execute under update + ownership. Copy complete original bytes; never truncate/regrow a published inode. */
  async repairTail(): Promise<void> {
    if (!this.partial) return;
    let source: FileHandle | undefined, target: FileHandle | undefined, temporary: string | undefined;
    try { await withCleanup(async () => {
      source = await this.open();
      const directory = dirname(this.path);
      temporary = join(directory, `.${this.state.conversationId}.${randomUUID()}.tmp`);
      target = await openPrivate(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
      const buffer = Buffer.alloc(64 * 1024);
      let offset = 0;
      while (offset < this.bytes) {
        const { bytesRead } = await io.read(source, buffer, Math.min(buffer.length, this.bytes - offset), offset);
        if (!bytesRead) throw error("IO_FAILED", "conversation.repair");
        await writeBytes(target, buffer.subarray(0, bytesRead)); offset += bytesRead;
      }
      await io.sync(target);
      const identity = await target.stat(); await io.close(target); target = undefined;
      await this.guard(); await checkRecordFile(this.path);
      if (!unchanged(await source.stat(), this.identity) || !unchanged(await io.lstat(this.path), this.identity)) throw error("IO_FAILED", "conversation.repair");
      await io.rename(temporary, this.path); temporary = undefined; await syncDirectory(directory);
      await checkRecordFile(this.path); const published = await io.lstat(this.path);
      if (!identical(identity, published) || published.size !== this.bytes) throw error("IO_FAILED", "conversation.repair");
      this.identity = published; this.partial = false;
    }, () => withCleanup(async () => { if (source) await io.close(source); },
      () => withCleanup(async () => { if (target) await io.close(target); }, async () => { if (temporary) await io.unlink(temporary); })));
    } catch (cause) { throw this.fail(cause); }
  }
  /** Called only inside update(); all validation finishes before the first write. */
  async append(payloads: readonly ConversationPayload[], toolAdmissions?: ReadonlyMap<string, ToolArgumentAdmission>): Promise<RunRecord[]> {
    if (this.fault) throw this.fault;
    const next = this.state.fork(), rows: RunRecord[] = [], serialized: string[] = [], completed: TurnSummaryInput[] = [];
    try {
      const proposed = new Set<string>();
      for (const payload of payloads) {
        const value = Object.assign(Object.create(null), conversationJson(payload, maxRecordLineBytes, "INVALID_ARGUMENT", recordTree),
          { conversationId: next.conversationId, sequence: next.sequence + 1, at: clock.now() });
        checkEnvelopeNodes(value);
        if (!checkCapturedConversationRecord(value)) throw error("INVALID_ARGUMENT", "conversation.append");
        if (value.type === "service.audit") {
          validateAudit(Object.hasOwn(this.services, value.service) ? this.services[value.service].validateAudit : undefined, value, "INVALID_ARGUMENT");
        }
        if (value.type === "tool.request") proposed.add(value.callId);
        serialized.push(serializeRecord(value)); rows.push(value);
        const turn = next.observe(value, { live: true, toolAdmissions });
        if (turn) completed.push(turn);
      }
      if ((toolAdmissions?.size ?? 0) !== proposed.size) throw error("INVALID_ARGUMENT", "conversation.admission");
    } catch (cause) { throw new RunnerError("INVALID_ARGUMENT", "conversation.append", { conversationId: this.state.conversationId,
      turnSequence: this.state.active?.turnSequence, cause }); }
    if (!rows.length) return [];
    const bytes = Buffer.from(serialized.join("\n") + "\n");
    try {
      if (this.partial) throw error("IO_FAILED", "conversation.append");
      const handle = await this.open(); let written: Stats | undefined;
      await withCleanup(async () => {
        await writeBytes(handle, bytes); await this.guard(); await checkRecordFile(this.path);
        written = await handle.stat();
        if (!unchanged(written, await io.lstat(this.path)) || written.size !== this.bytes + bytes.length) throw error("IO_FAILED", "conversation.append");
      }, () => io.close(handle));
      this.identity = written!; this.bytes += bytes.length; this.state = next;
    } catch (cause) { throw this.fail(cause); }
    // Only durable terminals reach reducers. Never cross an earlier derived fault, including one
    // found on a cold load. A derived fault cannot prevent this or subsequent source appends.
    const results: ConversationRunResult[] = [];
    if (!this.firstTurnSummaryFault && !this.resultFault) {
      for (const turn of completed) {
        try { results.push(await summarizeTurn(this.services, turn)); }
        catch (cause) { this.firstTurnSummaryFault = summaryFailure(turn, cause); break; }
      }
    }
    const fault = this.firstTurnSummaryFault;
    if (fault) this.resultFault ??= resultDiagnostic(next.conversationId, fault.cause, fault.turnSequence);
    else if (results.length) await this.persistResults(results);
    return rows;
  }
}
