/** One claimed input's model/tool loop and durable stop/failure boundary. */
import { isPromise } from "node:util/types";
import type { ChatModel, AuditEntry, JsonValue } from "@lychee-tools/contract";
const CHAT_SOURCE = "chat";
import { projectChatOutput } from "./chat-projection.ts";
import { captureAuditEntry } from "../audit.ts";
import type { ConversationErrorCode, ConversationToolResult } from "./contracts.ts";
import { captureToolResult, freezeJson } from "./tools.ts";
import { publicToolFailure } from "./failure.ts";
import type { ConversationTool } from "./types.ts";
import type { ConversationConfig } from "./config.ts";
import { conversationJson } from "./json.ts";
import { ConversationFile } from "./files.ts";
import { conversationFailureMessages as notices, sameConversationJson, type ConversationPayload } from "./state.ts";
import { methodValue } from "./agent-binding.ts";
import { bindConversationServices } from "./services.ts";
import { sameCallIds } from "./decision.ts";
import { diagnostic } from "../diagnostic.ts";
import { error, RunnerError } from "../errors.ts";
import { argument, captureJsonObjectPayload, nonempty } from "../value.ts";
import { captureAsyncDisposable } from "../services.ts";

type TurnEndReason = { kind: "stopped" } | { kind: "failed"; code: ConversationErrorCode };
/** Live identity only: never serialized, reconstructed from savedDecision, or reused after completion. */
export type ToolExecutionScope = Readonly<{ callId: string; tool: ConversationTool; arguments: { [key: string]: JsonValue } }>;
export class ConversationExecution {
  readonly controller = new AbortController();
  readonly file: ConversationFile;
  readonly config: ConversationConfig;
  readonly turnSequence: number;
  private reason?: TurnEndReason;
  private ended = false;
  private currentCall?: ToolExecutionScope;
  private readonly attempts = new Set<string>();
  constructor(file: ConversationFile, config: ConversationConfig) {
    this.file = file; this.config = config; this.turnSequence = file.state.active!.turnSequence;
  }
  private fail(code: ConversationErrorCode): void {
    if (this.ended) return;
    if (!this.reason || code === "RECORDING_FAILED") this.reason = { kind: "failed", code };
    this.controller.abort();
  }
  /** A quarantined file closes new admission while admitted work drains. */
  recordingFailure(): void { this.fail("RECORDING_FAILED"); }
  admit(): void {
    if (this.file.fault) throw this.file.fault;
    if (this.ended || this.reason) throw new RunnerError("CONTEXT_CLOSED", "conversation.execute", {
      conversationId: this.file.state.conversationId, turnSequence: this.turnSequence,
    });
  }
  /** Every service action belongs to the exact current call, not merely an approved ID. */
  admitCall(scope: ToolExecutionScope): void {
    this.admit();
    const active = this.file.state.active, call = active?.tools.get(scope.callId);
    argument(this.currentCall === scope && active?.turnSequence === this.turnSequence
      && active.tools.keys().next().value === scope.callId && call?.admission?.status === "valid"
      && call.kind === scope.tool.kind && call.name === scope.tool.name && this.config.tools.some(tool => tool === scope.tool)
      && sameConversationJson(call.arguments, scope.arguments));
    if (call.kind === "write") {
      const ids = this.file.state.decisionGroupCallIds(scope.callId), savedDecision = this.file.state.decisionsByCallId.get(scope.callId);
      argument(ids && savedDecision?.decision === "approve" && sameCallIds(ids, savedDecision.callIds));
    }
  }
  private contextual(cause: unknown): unknown {
    return RunnerError.is(cause) && !cause.conversationId && !cause.runId && !cause.jobId
      ? new RunnerError(cause.code, cause.phase, { conversationId: this.file.state.conversationId, turnSequence: this.turnSequence, cause }) : cause;
  }
  /** Stop is a process-local admission boundary. Crash recovery records interruption. */
  async stop(): Promise<void> {
    if (this.reason || this.ended || !this.file.state.active) return;
    this.reason = { kind: "stopped" }; this.controller.abort();
  }
  checkOwnership(): Promise<void>;
  checkOwnership<T>(start: () => T): Promise<Awaited<T>>;
  async checkOwnership<T>(start?: () => T): Promise<Awaited<T> | void> {
    // The inode may already contain a decision while its ACK and in-memory identity are still pending.
    const checked = await this.file.update(async () => {
      try { await this.file.check(); } catch (cause) { throw this.file.fail(cause); }
      // Only start the method here. Its Promise (and audits) settle outside the file queue.
      return { result: start?.() };
    }).catch(cause => {
      if (this.file.fault) this.fail("RECORDING_FAILED");
      throw cause;
    });
    return await checked.result;
  }
  async audit(service: string, entry: AuditEntry): Promise<string> {
    try {
      if (this.ended) throw error("CONTEXT_CLOSED", "conversation.audit");
      argument(arguments.length === 2);
      const captured = captureAuditEntry(entry);
      const admit = captured.event.endsWith(".request");
      if (admit && this.reason?.kind === "failed" && this.reason.code === "RECORDING_FAILED") throw error("CONTEXT_CLOSED", "conversation.audit");
      await this.file.update(async () => {
        if (this.ended || admit && this.reason?.kind === "failed" && this.reason.code === "RECORDING_FAILED") throw error("CONTEXT_CLOSED", "conversation.audit");
        await this.file.append([{ type: "service.audit", service, ...captured }]);
      });
      return captured.event;
    } catch (cause) { this.fail("RECORDING_FAILED"); throw this.contextual(cause); }
  }
  /** Tool facts share the durable file queue and retain the exact executing call identity. */
  async log(level: "info" | "warning" | "error", event: string, data?: { [key: string]: JsonValue }): Promise<void> {
    try {
      if (this.ended) throw error("CONTEXT_CLOSED", "tool.log");
      argument(nonempty(event) && this.currentCall);
      const captured = data === undefined ? undefined : captureJsonObjectPayload(data, "INVALID_ARGUMENT", "tool.log");
      const payload: ConversationPayload = { type: "tool.log", level, callId: this.currentCall.callId, event,
        ...(captured === undefined ? {} : { payload: captured }) };
      await this.file.update(() => {
        if (this.ended) throw error("CONTEXT_CLOSED", "tool.log");
        return this.file.append([payload]);
      });
    } catch (cause) { this.fail("RECORDING_FAILED"); const failure = this.contextual(cause); await this.saveDiagnostic(failure); throw failure; }
  }
  private async saveDiagnostic(cause: unknown): Promise<void> {
    if (this.file.fault || this.ended) return;
    const snapshot = diagnostic(cause);
    try { await this.file.update(() => this.file.append([{ type: "runner.log", level: "error", event: "conversation.dependency_failed", payload: snapshot }])); }
    catch { this.fail("RECORDING_FAILED"); }
  }
  /** Native failure facts survive a trusted tool catching the service rejection. */
  async serviceFailure(cause: unknown): Promise<void> { await this.saveDiagnostic(cause); }
  private async respond(callId: string, result: ConversationToolResult, onlyWhileAccepting = false): Promise<ConversationToolResult | undefined> {
    try {
      return await this.file.update(async () => {
        if (onlyWhileAccepting && !this.accepting) return;
        await this.file.append([{ type: "tool.response", callId, ...result }]);
        return result;
      });
    } catch (cause) { this.fail("RECORDING_FAILED"); throw cause; }
  }
  /** Skip only known untouched members while ordinary admission and recording remain open. */
  private async skipRemaining(callId: string): Promise<void> {
    const groupCallIds = this.file.state.decisionGroupCallIds(callId); argument(groupCallIds);
    for (const skippedCallId of groupCallIds.slice(groupCallIds.indexOf(callId) + 1)) {
      await this.file.update(async () => {
        if (!this.accepting) return;
        try { await this.file.check(); } catch (cause) { throw this.file.fail(cause); }
        this.admit(); argument(!this.currentCall && !this.attempts.has(skippedCallId));
        await this.file.append([{ type: "tool.response", callId: skippedCallId, status: "skipped", result: {
          code: "PREVIOUS_CALL_FAILED", failedCallId: callId, message: `An earlier call in the same approved proposal (${callId}) failed. This call did not run.`,
        } }]);
      }).catch(cause => { this.fail("RECORDING_FAILED"); throw cause; });
      if (!this.accepting) break;
    }
  }
  private async tool(callId: string): Promise<ConversationToolResult | undefined> {
    this.admit();
    const call = this.file.state.active!.tools.get(callId)!, tool = this.config.tools.find(tool => tool.name === call.name);
    if (!tool) { this.fail("TOOL_FAILED"); return; }
    // Invalid proposals are closed in the projection batch, before execution can begin.
    if (call.admission?.status !== "valid") { this.fail("RECORDING_FAILED"); return; }
    const original = conversationJson(call.arguments, 100_000_000) as { [key: string]: JsonValue };
    if (call.kind === "write") freezeJson(original);
    const argumentsSnapshot = conversationJson(call.arguments, 100_000_000) as { [key: string]: JsonValue };
    freezeJson(argumentsSnapshot);
    const scope = Object.freeze({ tool, callId, arguments: argumentsSnapshot });
    // Stop/ownership and admission share the file queue; the attempt budget is strictly process-local.
    await this.file.update(async () => {
      try { await this.file.check(); } catch (cause) { throw this.file.fail(cause); }
      this.admit(); argument(!this.currentCall && !this.attempts.has(callId));
      this.currentCall = scope;
      try { this.admitCall(scope); await this.file.append([{ type: "tool.start", callId }]); this.attempts.add(callId); }
      catch (cause) { this.currentCall = undefined; this.fail("RECORDING_FAILED"); throw cause; }
    });
    let bound: Awaited<ReturnType<typeof bindConversationServices>>;
    try { this.admitCall(scope); bound = await bindConversationServices(this, scope); }
    catch (cause) { this.currentCall = undefined; throw cause; }
    if (bound.bindingFailure) {
      this.currentCall = undefined;
      const failure = bound.bindingFailure;
      if (failure.kind === "cleanup") {
        this.fail("RECORDING_FAILED");
        await this.saveDiagnostic(failure.cleanup);
        await this.saveDiagnostic(failure.cause);
        return;
      }
      await this.saveDiagnostic(failure.cause);
      // Factory messages can contain host paths or credentials. The private diagnostic keeps the cause.
      return this.respond(callId, { status: "failed", result: { name: "Error", message: "Tool dependencies are temporarily unavailable." } }, true);
    }
    let value: unknown, failed = false, captureFailed = false, cause: unknown, failure: ConversationToolResult | undefined;
    let retainFailure = false;
    try {
      // Async construction cleanup adds a yield; stop/ownership may have changed before execute.
      this.admitCall(scope);
      const returned = tool.execute.call(tool, original, bound.context);
      const resolved = isPromise(returned) ? await returned : returned;
      try { value = captureToolResult(resolved, tool); }
      catch (caught) { captureFailed = true; cause = caught; }
    } catch (caught) {
      failed = true; cause = caught;
      const projection = bound.invocation.projectedFailure;
      failure = projection?.result ?? publicToolFailure(caught);
      retainFailure = projection?.retainIfRecordingFailed === true;
    }
    finally {
      try { await bound.finish(); }
      catch (cleanup) { this.fail("RECORDING_FAILED"); await this.saveDiagnostic(cleanup); }
      finally { this.currentCall = undefined; }
    }
    if (failed) await this.saveDiagnostic(cause);
    if (this.reason?.kind === "failed" && this.reason.code === "RECORDING_FAILED") {
      // Only the exact managed invocation's trusted projector can retain a safe failure.
      if (!this.file.fault && retainFailure && failure) await this.respond(callId, failure);
      return;
    }
    if (captureFailed) { await this.saveDiagnostic(cause); this.fail("TOOL_FAILED"); return; }
    let result: ConversationToolResult;
    if (failed) {
      result = failure!;
    } else result = value as ConversationToolResult;
    if (!this.file.fault) return this.respond(callId, result);
  }
  /** The command must name the exact current invitation, not its first member or a guessed subset. */
  assertCurrentDecisionGroup(callIds: readonly string[]): void {
    this.admit();
    const ids = this.file.state.decisionGroupCallIds(callIds[0]);
    argument(ids && sameCallIds(ids, callIds));
  }
  private async finish(): Promise<void> {
    await this.file.update(async () => {
      const active = this.file.state.active;
      if (!active) { this.ended = true; return; }
      for (const callId of active.tools.keys()) {
        const skip = this.reason?.kind === "stopped" && !active.started.has(callId);
        const code = skip ? "STOPPED" : this.reason?.kind === "failed" ? this.reason.code : "RESULT_UNAVAILABLE";
        await this.file.append([{ type: "tool.response", callId, status: skip ? "skipped" : "failed",
          result: { code, message: "This turn did not produce a confirmed tool result." } }]);
      }
      const turnSequence = this.turnSequence;
      if (this.reason?.kind === "stopped") await this.file.append([{ type: "turn.end", turnSequence, status: "stopped" }]);
      else if (this.reason?.kind === "failed") await this.file.append([{ type: "turn.end", turnSequence, status: "failed",
        errorCode: this.reason.code, errorMessage: notices[this.reason.code] }]);
      else await this.file.append([{ type: "turn.end", turnSequence, status: "completed" }]);
      this.ended = true;
    });
  }
  get accepting(): boolean { return !this.ended && !this.reason && !this.file.fault; }
  get ready(): boolean {
    if (this.reason) return true;
    const first = this.file.state.active?.tools.entries().next().value;
    return !first || first[1].admission?.status !== "valid" || first[1].kind !== "write" || this.file.state.decisionsByCallId.has(first[0]);
  }
  async runTurn(): Promise<void> {
    let parked = false, finishFailure: unknown;
    let chatClient: ChatModel | undefined, dispose: (() => unknown) | undefined, chat: ChatModel["chat"] | undefined;
    let auditing = true;
    const chatAudits = new Set<Promise<void>>();
    const auditChat = (...args: Parameters<Parameters<ConversationConfig["chatService"]["createClient"]>[0]>) => {
      const operation = (async () => {
        if (!auditing) throw error("CONTEXT_CLOSED", "conversation.chat");
        await this.audit(CHAT_SOURCE, ...args);
      })();
      chatAudits.add(operation);
      void operation.then(() => chatAudits.delete(operation), () => chatAudits.delete(operation));
      return operation;
    };
    try {
      for (;;) {
        this.admit();
        const calls = [...this.file.state.active!.tools];
        if (calls.length) {
          for (const [callId, call] of calls) {
            if (this.reason) break;
            if (!this.file.state.active!.tools.has(callId)) continue;
            if (call.kind === "write" && call.admission?.status === "valid") {
              const savedDecision = this.file.state.decisionsByCallId.get(callId);
              if (!savedDecision) { parked = true; return; }
              if (savedDecision.decision === "reject") {
                await this.respond(callId, { status: "failed", result: { code: "REJECTED", message: "The user rejected this tool call." } });
                continue;
              }
            }
            const toolResponse = await this.tool(callId);
            // Only the captured tool status drives policy; business result fields never do.
            if (toolResponse?.status === "failed" && call.kind === "write" && call.admission?.status === "valid"
              && this.file.state.decisionsByCallId.get(callId)?.decision === "approve" && this.accepting)
              await this.skipRemaining(callId);
          }
          if (this.reason) break;
        }
        this.admit();
        if (!chatClient) {
          const created = Reflect.apply(this.config.chatService.createClient, undefined, [auditChat]);
          argument(isPromise(created)); chatClient = await created;
          const disposable = captureAsyncDisposable(chatClient);
          dispose = disposable ? () => disposable[Symbol.asyncDispose]() : undefined;
          chat = methodValue(chatClient, "chat") as ChatModel["chat"];
          await this.checkOwnership();
        }
        this.admit();
        const before = this.file.state.sequence;
        const response = await Reflect.apply(chat!, chatClient, [{ instructions: this.file.state.lastInstructions,
          input: structuredClone(this.file.state.chatInputItems()), signal: this.controller.signal,
          tools: this.config.declarations }]);
        const saved = this.file.state.active?.chatResponse;
        if (this.reason) break;
        const reported = saved?.status === response.status || saved?.status === "cancelled" && response.status === "failed";
        if (!saved || saved.sequence <= before || !reported) { this.fail("RECORDING_FAILED"); break; }
        if (response.status !== "completed") { this.fail("MODEL_FAILED"); break; }
        const projection = projectChatOutput(response.output, this.config.tools);
        await this.file.update(async () => {
          if (!this.accepting) return;
          try { await this.file.append(projection.rows, projection.admissions); }
          catch (cause) { if (this.file.fault) this.fail("RECORDING_FAILED"); throw cause; }
        });
        // Immediate argument failures close their calls but still need a follow-up model response.
        if (!projection.admissions.size) break;
      }
    } catch (cause) {
      if (!this.reason) { this.fail("MODEL_FAILED"); await this.saveDiagnostic(cause); }
      else if (this.reason.kind === "failed" && this.reason.code === "RECORDING_FAILED") await this.saveDiagnostic(cause);
    } finally {
      try { await dispose?.(); }
      catch (cause) { parked = false; this.fail("RECORDING_FAILED"); await this.saveDiagnostic(cause); }
      auditing = false;
      await Promise.allSettled([...chatAudits]);
      try { if (!parked) await this.finish(); }
      catch (cause) { finishFailure = this.file.fail(cause); this.ended = true; this.controller.abort(); }
    }
    if (finishFailure) throw finishFailure;
  }
}
