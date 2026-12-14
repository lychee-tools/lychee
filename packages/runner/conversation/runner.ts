/** Lightweight identity-bound handles; execution ownership and durable FIFO scheduling are private. */
import { isProxy } from "node:util/types";
import type { ChatAuditEntry } from "@lychee-tools/contract";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { captureDecisionCommand, toToolDecisionRecord } from "./decision.ts";
import { captureConversationConfig, type ConversationConfig } from "./config.ts";
import { ConversationFiles, operation } from "./reader.ts";
import { captureTimeContext } from "./time-context.ts";
import { ConversationFile, readConversation } from "./files.ts";
import { ConversationExecution } from "./execute.ts";
import { sameConversationJson } from "./state.ts";
import { rebuildConversationResults } from "./rebuild.ts";
import { conversationCandidates } from "../store/catalog.ts";
import { createWithRunId } from "../store/allocation.ts";
import { acquireNamedLock, type LockLease } from "../store/lock.ts";
import { historyRoot } from "../store/root.ts";
import { error, RunnerError } from "../errors.ts";
import { argument, nonempty, properties } from "../value.ts";
import type { ServiceDefinitions } from "../types.ts";
import type { Conversation, ConversationRunner, ConversationRunnerOptions } from "./types.ts";

const owners = new Map<string, LockLease>();
const testingOwners = new Map<string, { flush(conversationId: string): Promise<void>; drain(): Promise<void>; close(): Promise<void> }>();
function requireTestingOwner(root: string) {
  const owner = testingOwners.get(root);
  if (!owner) throw new Error(`No Conversation owner for ${root}; pass the canonical record directory`);
  return owner;
}
export const conversationTesting = {
  async releaseOwner(root: string): Promise<void> { await testingOwners.get(root)?.close(); },
  async flush(root: string, conversationId: string): Promise<void> { await requireTestingOwner(root).flush(conversationId); },
  /** Wait for the one-shot scan and recovery queues, not for models/tools that may be parked. */
  async drain(root: string): Promise<void> { await requireTestingOwner(root).drain(); },
};
class Conversations {
  readonly config: ConversationConfig;
  private root?: string;
  private lease?: LockLease;
  private acquiring?: Promise<void>;
  private sweep?: Promise<void>;
  private readonly lifetime = new AbortController();
  private closed = false;
  private ownerFault?: RunnerError;
  private closing?: Promise<void>;
  private files = new Map<string, ConversationFile>();
  private loading = new Map<string, Promise<ConversationFile>>();
  private targets = new Set<Promise<ConversationFile>>();
  // Loading a validated prefix is not recovery. Keep uncompleted recovery pending across prepare retries.
  private needsRecovery = new Set<string>();
  private executions = new Map<string, ConversationExecution>();
  private running = new Set<string>();
  private enabled = false;
  readonly reader: ConversationFiles;
  constructor(config: ConversationConfig) { this.config = config; this.reader = new ConversationFiles(config.recordDirectory); }
  private async owned(): Promise<void> {
    if (this.ownerFault) throw this.ownerFault;
    try {
      if (this.closed || !this.root || !this.lease || owners.get(this.root) !== this.lease) throw error("CONTEXT_CLOSED", "conversation.owner");
      await this.lease.check();
      if (this.ownerFault) throw this.ownerFault;
      if (this.closed) throw error("CONTEXT_CLOSED", "conversation.owner");
    } catch (cause) {
      // Latch before notifying: abort listeners may re-enter this boundary. Losing
      // the global owner revokes every issued execution capability, including parked
      // approvals in other Conversations. Notification is synchronous and writes nothing.
      if (!this.ownerFault) {
        this.ownerFault = RunnerError.is(cause) ? cause : error("IO_FAILED", "conversation.owner", cause);
        for (const execution of this.executions.values()) execution.recordingFailure();
      }
      // Neither scheduling nor later ACKs may resume if the IO failure disappears.
      throw this.ownerFault;
    }
  }
  private open(): void {
    if (this.lifetime.signal.aborted) throw error("CONTEXT_CLOSED", "conversation.prepare");
  }
  private async drain(): Promise<void> {
    await this.sweep;
    await Promise.allSettled([...this.loading.values()]);
    await Promise.allSettled([...this.files.values()].map(file => file.update(() => {})));
  }
  private close(): Promise<void> {
    return this.closing ??= (async () => {
      // Cancel readers and the next recovery action, but let an already-started append and
      // its derived publication drain under the still-valid lease before releasing it.
      this.lifetime.abort(); this.enabled = false;
      await this.drain(); this.closed = true;
      await this.lease!.release();
      owners.delete(this.root!); testingOwners.delete(this.root!);
    })();
  }
  private acquire(): Promise<void> {
    if (this.acquiring) return this.acquiring;
    const acquiring = (async () => {
      const root = (await historyRoot(this.config.recordDirectory, true))!;
      if (owners.has(root)) throw error("RUN_BUSY", "conversation.owner");
      const lease = await acquireNamedLock(root, "conversations.lock", "conversation.owner");
      if (owners.has(root)) { await lease.release(); throw error("RUN_BUSY", "conversation.owner"); }
      owners.set(root, lease); this.root = root; this.lease = lease;
      testingOwners.set(root, {
        flush: async conversationId => { await this.files.get(conversationId)?.update(() => {}); },
        drain: () => this.drain(), close: () => this.close(),
      });
    })();
    this.acquiring = acquiring;
    void acquiring.catch(() => { if (this.acquiring === acquiring) this.acquiring = undefined; });
    return acquiring;
  }
  private async check(file: ConversationFile): Promise<void> {
    try { await file.check(); }
    catch (cause) { const fault = file.fail(cause); this.executions.get(file.state.conversationId)?.recordingFailure(); throw fault; }
  }

  private async recover(file: ConversationFile): Promise<void> {
    await file.update(async () => {
      this.open(); await this.owned();
      await file.repairTail();
      await this.check(file);
      this.open();
      const active = file.state.active;
      if (!active) return;
      for (const callId of file.state.active!.tools.keys()) {
        this.open();
        await file.append([{ type: "tool.response", callId, status: "failed", result: {
          code: "RESULT_UNAVAILABLE", message: "The tool result was not fully saved, so the outcome could not be confirmed.",
        } }]);
      }
      this.open();
      await file.append([{ type: "turn.end", turnSequence: active.turnSequence, status: "failed",
        errorCode: "INTERRUPTED", errorMessage: "The previous turn was interrupted and was not retried." }]);
    });
  }
  private load(conversationId: string, path?: string): Promise<ConversationFile> {
    const pending = this.loading.get(conversationId); if (pending) return pending;
    const loading = (async () => {
      this.open(); await this.owned();
      let file = this.files.get(conversationId);
      if (!file) {
        let target: string;
        try { target = path ?? await this.reader.filePath(conversationId); }
        catch (cause) { throw new RunnerError(RunnerError.is(cause) && cause.code !== "NOT_FOUND" ? cause.code : "IO_FAILED", "conversation.lookup", { conversationId, cause }); }
        const scan = await readConversation(target, conversationId, { signal: this.lifetime.signal, services: this.config.auditServices });
        this.open(); await this.owned();
        file = new ConversationFile(target, scan, () => this.owned());
        this.files.set(conversationId, file); this.needsRecovery.add(conversationId);
      }
      // Never check a torn cached prefix before its pending recovery, and never treat
      // a live execution (including a parked approval) as a crashed ConversationRun.
      if (this.needsRecovery.has(conversationId)) {
        await this.recover(file); this.needsRecovery.delete(conversationId);
      } else await file.update(() => this.check(file!));
      return file;
    })();
    this.loading.set(conversationId, loading);
    void loading.then(() => { this.loading.delete(conversationId); }, () => { this.loading.delete(conversationId); });
    return loading;
  }
  private prepareTarget(conversationId: string): Promise<ConversationFile> {
    const target = operation(this.load(conversationId), "conversation.prepare", conversationId);
    this.targets.add(target);
    void target.then(() => { this.targets.delete(target); }, () => { this.targets.delete(target); });
    return target;
  }
  private startSweep(): void {
    if (this.sweep || this.lifetime.signal.aborted) return;
    this.sweep = (async () => {
      try {
        // Starting from the accepting command's finally is not enough: a microtask
        // would still compete with ACK/user.message IO. Yield a real event-loop turn.
        await yieldTurn(undefined, { signal: this.lifetime.signal });
        this.open(); await this.owned();
        // Candidate discovery checks the directory and names only. Single-file
        // metadata/read failures belong to the per-Conversation boundary below.
        const files = await conversationCandidates(this.root!);
        for (const { conversationId, path } of files) {
          await yieldTurn(undefined, { signal: this.lifetime.signal });
          // Requests that arrived during the previous file get priority over the next.
          while (this.targets.size) { await Promise.allSettled([...this.targets]); this.open(); }
          this.open(); await this.owned();
          if (this.files.has(conversationId) && !this.needsRecovery.has(conversationId)) continue;
          try { await this.load(conversationId, path); }
          catch (cause) {
            this.open(); await this.owned(); // Global owner failures stop the sweep, not just this file.
            this.recoveryWarning(cause, conversationId);
          }
          this.schedule(); // No all-history barrier for already-ACKed pending turns.
        }
      } catch (cause) { if (!this.lifetime.signal.aborted) this.recoveryWarning(cause); }
    })();
  }
  private recoveryWarning(cause: unknown, conversationId?: string): void {
    if (this.lifetime.signal.aborted) return;
    const fault = new RunnerError(RunnerError.is(cause) ? cause.code : "IO_FAILED", "conversation.recovery", { conversationId, cause });
    process.emitWarning(JSON.stringify({ conversationId, inputSequence: this.files.get(conversationId ?? "")?.state.active?.turnSequence,
      diagnostic: fault.diagnostic }), { code: "RUNNER_CONVERSATION_RECOVERY", type: "RunnerWarning" });
  }
  private schedule(): void {
    if (!this.enabled || this.ownerFault || this.lifetime.signal.aborted) return;
    for (const file of this.files.values()) {
      const conversationId = file.state.conversationId, execution = this.executions.get(conversationId);
      if (file.fault || this.needsRecovery.has(conversationId) || this.running.has(conversationId) || (file.state.active ? !execution?.ready : !file.state.pendingTurns.size)) continue;
      this.running.add(conversationId);
      void (execution ? execution.runTurn() : this.startTurn(file)).catch(cause => this.backgroundFailure(file, cause)).finally(() => {
        if (!file.state.active || file.fault) this.executions.delete(conversationId);
        this.running.delete(conversationId); this.schedule();
      });
    }
  }
  private backgroundFailure(file: ConversationFile, cause: unknown): void {
    const fault = file.fail(cause);
    if (this.lifetime.signal.aborted) return;
    process.emitWarning(JSON.stringify({ conversationId: file.state.conversationId, inputSequence: file.state.active?.turnSequence,
      diagnostic: fault.diagnostic }), { code: "RUNNER_CONVERSATION_RECORDING", type: "RunnerWarning" });
  }
  private async startTurn(file: ConversationFile): Promise<void> {
    const execution = await file.update(async () => {
      this.open();
      if (file.state.active || !file.state.pendingTurns.size) return undefined;
      const first = file.state.pendingTurns.values().next().value!;
      const instructions = file.state.lastInstructions !== this.config.instructions ? this.config.instructions : undefined;
      const time = this.config.clock ? captureTimeContext(this.config.clock, first.at) : undefined;
      await file.append([{ type: "turn.start", turnSequence: first.sequence,
        ...(instructions === undefined ? {} : { instructions }), ...(time === undefined ? {} : { time }) }]);
      const execution = new ConversationExecution(file, this.config); this.executions.set(file.state.conversationId, execution); return execution;
    });
    await execution?.runTurn();
  }
  private handle(conversationId: string): Conversation {
    const reader = this.reader.handle(conversationId);
    const send = (message: Parameters<Conversation["sendMessage"]>[0], count: number) =>
      operation(this.send(conversationId, message, count), "conversation.send", conversationId);
    const decide = (decision: Parameters<Conversation["decide"]>[0], count: number) =>
      operation(this.decide(conversationId, decision, count), "conversation.decide", conversationId);
    const stop = (count: number) => operation(this.stop(conversationId, count), "conversation.stop", conversationId);
    return Object.freeze({ ...reader,
      sendMessage(message) { return send(message, arguments.length); },
      decide(decision) { return decide(decision, arguments.length); },
      stop() { return stop(arguments.length); },
    } satisfies Conversation);
  }
  async create(count: number): Promise<Conversation> {
    argument(count === 0); await this.acquire(); await this.owned();
    return createWithRunId(this.root!, async conversationId => {
      // Reserve the per-file promise before publication: a concurrent sweep/target
      // may discover the new inode while create is still publishing its result file.
      const creating = (async () => {
        const file = await ConversationFile.create(this.root!, conversationId, () => this.owned(), this.config.auditServices);
        this.files.set(conversationId, file); return file;
      })();
      this.loading.set(conversationId, creating);
      try { await creating; return this.handle(conversationId); }
      finally { this.loading.delete(conversationId); }
    });
  }
  async get(identity: { conversationId: string }, count: number): Promise<Conversation | null> {
    const conversationId = await this.reader.locate(identity, count); return conversationId === null ? null : this.handle(conversationId);
  }
  /** Called inside the file queue: an active turn without execution/recovery ownership cannot ACK commands. */
  private preparedExecution(file: ConversationFile): ConversationExecution | undefined {
    const conversationId = file.state.conversationId, execution = this.executions.get(conversationId);
    if (this.needsRecovery.has(conversationId) || file.state.active && !execution) throw new RunnerError("INVALID_DATA", "conversation.prepare", {
      conversationId, turnSequence: file.state.active?.turnSequence,
    });
    return execution;
  }
  private async send(conversationId: string, message: { text: string }, count: number): Promise<void> {
    argument(count === 1 && !isProxy(message));
    const { text } = properties(message, ["text"]);
    argument(nonempty(text));
    await this.commit(conversationId, async file => {
      this.preparedExecution(file);
      await file.append([{ type: "turn.user", message: text }]);
    }, true);
  }
  private async decide(conversationId: string, decision: Parameters<Conversation["decide"]>[0], count: number): Promise<void> {
    argument(count === 1);
    const decisionRecord = toToolDecisionRecord(captureDecisionCommand(decision));
    await this.commit(conversationId, async file => {
      const execution = this.preparedExecution(file);
      await this.check(file);
      const head = decisionRecord.callIds[0];
      const savedDecision = file.state.decisionsByCallId.get(head);
      if (savedDecision) { argument(sameConversationJson(savedDecision, decisionRecord)); return; }
      argument(execution && file.state.pendingDecisionGroupHeads().includes(head));
      execution.assertCurrentDecisionGroup(decisionRecord.callIds);
      await file.append([decisionRecord]);
    });
  }
  private async stop(conversationId: string, count: number): Promise<void> {
    argument(count === 0);
    await this.commit(conversationId, async file => { await this.check(file); await this.preparedExecution(file)?.stop(); });
  }
  private async commit(conversationId: string, update: (file: ConversationFile) => Promise<void>, enableFifo = false): Promise<void> {
    await this.acquire(); await this.owned();
    try {
      const file = await this.prepareTarget(conversationId); await this.owned();
      await file.update(() => { this.open(); return update(file); });
      if (enableFifo) this.enabled = true;
      this.schedule();
    } finally { this.startSweep(); }
  }
}
export function createConversationRunner<const S extends ServiceDefinitions, const E extends ChatAuditEntry, const C extends object>(
  options: ConversationRunnerOptions<S, E> & { chatService: C },
): ConversationRunner<S, E, C> {
  argument(arguments.length === 1);
  const conversations = new Conversations(captureConversationConfig(options));
  // Registered types describe native evidence; the reader validates only the record protocol.
  return Object.freeze({
    createConversation() { return operation(conversations.create(arguments.length), "conversation.create"); },
    getConversation(identity) { return operation(conversations.get(identity, arguments.length), "conversation.get"); },
    listConversations() { return operation(conversations.reader.list(arguments.length), "conversation.list"); },
    rebuildConversationResults() { return operation(rebuildConversationResults(conversations.config.recordDirectory, arguments.length, conversations.config.auditServices), "conversation.rebuild"); },
  } satisfies ConversationRunner) as unknown as ConversationRunner<S, E, C>;
}
