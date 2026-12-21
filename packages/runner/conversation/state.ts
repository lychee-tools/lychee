/** Conversation wire replay and live authorization state. A restarted process never inherits execution grants. */
import type { ChatAuditEntry, ChatInputItem, JsonValue } from "@lychee-tools/contract";
const CHAT_SOURCE = "chat";
import { error } from "../errors.ts";
import type { CapturedAuditServices } from "../service-definitions.ts";
import type { TurnAudit, TurnSummaryInput } from "./turn-summary.ts";
import { freezeJson } from "./json.ts";
import type { JobRecord } from "../job/record-schema.ts";
import type { ConversationRecord, ToolDecisionRecord } from "./contracts.ts";
import { fingerprint, stringifyJson } from "../json.ts";
import { FactsAccumulator } from "../facts.ts";
import { sameCallIds } from "./decision.ts";

export type ConversationPayload<R = ConversationRecord> = R extends ConversationRecord ? Omit<R, "conversationId" | "sequence" | "at"> : never;
export type ToolArgumentAdmission = { readonly status: "valid" } | { readonly status: "invalid"; readonly message: string };
export type ConversationObservation = { live?: boolean; toolAdmissions?: ReadonlyMap<string, ToolArgumentAdmission> };
type Tool = Extract<ConversationRecord, { type: "tool.request" }> & { admission?: ToolArgumentAdmission };
type ToolResult = Extract<ConversationRecord, { type: "tool.response" }>;
type PendingUserTurn = Extract<ConversationRecord, { type: "turn.user" }>;
type ActiveTurn = {
  turnSequence: number; startedAt: string;
  context: ChatInputItem[]; tools: Map<string, Tool>; started: Set<string>;
  batch: Tool[]; results: Map<string, ToolResult>; chatResponse?: { sequence: number; status: string }; chatRequestId?: string;
  projection: boolean; hasAnswer: boolean; hadTools: boolean;
};
export const conversationFailureMessages = {
  MODEL_FAILED: "The model call did not complete the turn.", TOOL_FAILED: "A tool result did not meet the execution contract.",
  RECORDING_FAILED: "The turn records could not be saved.", INTERRUPTED: "The previous turn was interrupted and was not retried.",
} as const;
function valid(ok: unknown): asserts ok { if (!ok) throw error("INVALID_DATA", "conversation.records"); }
export const sameConversationJson = (a: unknown, b: unknown): boolean => fingerprint(a as JsonValue) === fingerprint(b as JsonValue);
function invalidArguments(result: JsonValue): boolean {
  return !!result && typeof result === "object" && !Array.isArray(result) && result.code === "INVALID_ARGUMENT";
}
function replyItem(row: Extract<ConversationRecord, { type: "turn.assistant" }>): ChatInputItem {
  if (!row.itemId) return { role: "assistant", content: row.message };
  return { type: "message", role: "assistant", id: row.itemId, status: "completed", content: [{ type: "output_text", text: row.message, annotations: [] }] };
}

export class ConversationState {
  sequence = 0;
  createdAt = "";
  updatedAt = "";
  pendingTurns = new Map<number, PendingUserTurn>();
  context: ChatInputItem[] = [];
  lastInstructions = "";
  active?: ActiveTurn;
  decisionsByCallId = new Map<string, ToolDecisionRecord>();
  private chatRequestIds = new Set<string>();
  private chatResponseIds = new Set<string>();
  private toolIds = new Set<string>();
  private itemIds = new Set<string>();
  private turnFacts = new FactsAccumulator();
  private audit?: TurnAudit;
  readonly conversationId: string;
  private readonly services?: CapturedAuditServices;
  constructor(conversationId: string, services?: CapturedAuditServices) {
    this.conversationId = conversationId; this.services = services;
  }
  fork(): ConversationState {
    const next = Object.assign(new ConversationState(this.conversationId, this.services), this);
    next.pendingTurns = new Map(this.pendingTurns); next.context = this.context.slice(); next.decisionsByCallId = new Map(this.decisionsByCallId);
    next.toolIds = new Set(this.toolIds); next.itemIds = new Set(this.itemIds);
    next.chatRequestIds = new Set(this.chatRequestIds); next.chatResponseIds = new Set(this.chatResponseIds);
    next.turnFacts = this.turnFacts.fork();
    if (this.active) next.active = { ...this.active, context: this.active.context.slice(), tools: new Map(this.active.tools),
      started: new Set(this.active.started), batch: this.active.batch.slice(), results: new Map(this.active.results) };
    return next;
  }
  private parameterFailure(active: ActiveTurn, response: ToolResult | undefined): boolean {
    return response?.status === "failed" && !active.started.has(response.callId)
      && !this.decisionsByCallId.has(response.callId) && invalidArguments(response.result);
  }
  /** Approval groups are maximal adjacent writes in one durable model output batch. */
  decisionGroupCallIds(callId: string): string[] | undefined {
    const active = this.active;
    if (!active) return undefined;
    const batch = active.batch;
    const eligible = (tool: Tool | undefined) => tool?.kind === "write" && tool.admission?.status !== "invalid"
      && !this.parameterFailure(active, active.results.get(tool.callId));
    let i = batch.findIndex(tool => tool.callId === callId);
    if (!eligible(batch[i])) return undefined;
    while (i > 0 && eligible(batch[i-1]) && batch[i-1].sequence+1 === batch[i].sequence) i--;
    const ids = [batch[i].callId];
    while (eligible(batch[i+1]) && batch[i].sequence+1 === batch[i+1].sequence) ids.push(batch[++i].callId);
    return ids;
  }
  pendingDecisionGroupHeads(): string[] {
    if (!this.active) return [];
    return [...this.active.tools.keys()].filter(callId => {
      const ids = this.decisionGroupCallIds(callId);
      return ids?.[0] === callId && ids.every(memberCallId => this.active?.tools.get(memberCallId)?.admission?.status === "valid" && !this.decisionsByCallId.has(memberCallId));
    });
  }
  private outputs(active: ActiveTurn): ChatInputItem[] {
    return active.batch.map(tool => {
      const result = active.results.get(tool.callId); valid(result);
      const savedDecision = this.decisionsByCallId.get(tool.callId);
      const review = savedDecision && { decision: savedDecision.decision, ...(savedDecision.reason === undefined ? {} : { reason: savedDecision.reason }) };
      return { type: "function_call_output", call_id: tool.callId, output: stringifyJson({ status: result.status, result: result.result, ...(review ? { review } : {}) }) };
    });
  }
  chatInputItems(): ChatInputItem[] {
    const active = this.active; valid(active && !active.tools.size);
    return [...this.context, ...active.context, ...this.outputs(active)];
  }
  private chatAudit(entry: ChatAuditEntry, sequence: number, active: ActiveTurn, live: boolean) {
    const chatCallId = entry.payload.callId;
    if (entry.event === "chat.request") {
      valid(!active.chatRequestId && !active.tools.size && !this.chatRequestIds.has(chatCallId) && !this.chatResponseIds.has(chatCallId));
      active.context.push(...this.outputs(active)); active.batch = []; active.results.clear(); active.started.clear();
      active.chatRequestId = chatCallId; active.hasAnswer = false; active.hadTools = false; active.projection = false; this.chatRequestIds.add(chatCallId);
    } else {
      valid(!this.chatResponseIds.has(chatCallId) && (!active.chatRequestId || active.chatRequestId === chatCallId) && !active.tools.size);
      if (entry.payload.status === "completed") {
        // Historical archives can retain one-sided evidence; live projection still requires
        // an acknowledged request. A new historical response closes the preceding batch.
        if (live) valid(active.chatRequestId === chatCallId);
        if (!active.chatRequestId) {
          active.context.push(...this.outputs(active)); active.batch = []; active.results.clear(); active.started.clear();
          active.hasAnswer = false; active.hadTools = false;
        }
      }
      this.chatResponseIds.add(chatCallId); active.chatRequestId = undefined;
      active.chatResponse = { sequence, status: entry.payload.status }; active.projection = entry.payload.status === "completed";
    }
  }
  private retainAudit({ service, event, payload }: Extract<ConversationRecord, { type: "service.audit" }>): void {
    if (!this.services || !Object.hasOwn(this.services, service) || !this.services[service].summarizeAudit) return;
    // Payload is already detached by record capture. Forks share only immutable evidence.
    if (payload !== undefined) freezeJson(payload);
    const entry = Object.freeze(payload === undefined ? { event } : { event, payload });
    this.audit = { source: service, entry, previous: this.audit };
  }
  observe(entry: ConversationRecord | JobRecord, options: ConversationObservation = {}): TurnSummaryInput | undefined {
    valid("conversationId" in entry && entry.conversationId === this.conversationId && entry.sequence === this.sequence + 1);
    if (!this.sequence) valid(entry.type === "conversation.info");
    const active = this.active;
    let completed: TurnSummaryInput | undefined;
    switch (entry.type) {
      case "conversation.info": valid(this.sequence === 0); this.createdAt = entry.at; break;
      case "turn.user": this.pendingTurns.set(entry.sequence, entry); break;
      case "turn.start": {
        const source = this.pendingTurns.get(entry.turnSequence);
        valid(!active && source && this.pendingTurns.keys().next().value === source.sequence);
        if (entry.instructions !== undefined) this.lastInstructions = entry.instructions;
        valid(this.lastInstructions);
        const context: ChatInputItem[] = [];
        // Preserve the original model context when replaying a turn with a persisted time snapshot.
        if (entry.time) context.push({ role: "developer",
          content: "Current input time context (applies only to the following user message):\n" + JSON.stringify({
            inputSequence: source.sequence, inputReceivedAt: source.at, ...entry.time,
          }),
        });
        context.push({ role: "user", content: source.message }); this.pendingTurns.delete(source.sequence);
        this.turnFacts = new FactsAccumulator(); this.chatRequestIds = new Set(); this.chatResponseIds = new Set();
        this.active = { turnSequence: source.sequence, startedAt: entry.at, context, tools: new Map(), started: new Set(), batch: [], results: new Map(),
          projection: false, hasAnswer: false, hadTools: false };
        break;
      }
      case "turn.assistant": case "turn.reasoning": case "tool.request": {
        valid(active?.projection);
        if (entry.itemId !== undefined) { valid(!this.itemIds.has(entry.itemId)); this.itemIds.add(entry.itemId); }
        if (entry.type === "turn.assistant") {
          active.context.push(replyItem(entry)); active.hasAnswer ||= !!entry.message.trim();
        } else if (entry.type === "turn.reasoning") {
          active.context.push({ type: "reasoning", id: entry.itemId, encrypted_content: entry.encryptedContent,
            summary: entry.summary.map(text => ({ type: "summary_text", text })) });
        } else {
          valid(!this.toolIds.has(entry.callId)); this.toolIds.add(entry.callId);
          const admitted = options.toolAdmissions?.get(entry.callId);
          if (options.live) valid(admitted?.status === "valid" || admitted?.status === "invalid");
          const tool = { ...entry, ...(admitted ? { admission: Object.freeze({ ...admitted }) } : {}) };
          active.tools.set(entry.callId, tool); active.batch.push(tool); active.hadTools = true;
          active.context.push({ type: "function_call", ...(entry.itemId === undefined ? {} : { id: entry.itemId }), call_id: entry.callId,
            name: entry.name, arguments: stringifyJson(entry.arguments) });
        }
        break;
      }
      case "tool.decision": {
        const ids = this.decisionGroupCallIds(entry.callIds[0]);
        valid(active && ids && sameCallIds(ids, entry.callIds) && ids.every(memberCallId => active.tools.has(memberCallId) &&
          (!options.live || active.tools.get(memberCallId)?.admission?.status === "valid") && !this.decisionsByCallId.has(memberCallId)));
        const decisionRecord = Object.freeze({ type: entry.type, callIds: [...entry.callIds], decision: entry.decision,
          ...(entry.reason === undefined ? {} : { reason: entry.reason }) });
        for (const memberCallId of ids) this.decisionsByCallId.set(memberCallId, decisionRecord);
        active.projection = false;
        break;
      }
      case "tool.start": {
        const tool = active?.tools.get(entry.callId);
        valid(active && tool && active.tools.keys().next().value === entry.callId && !active.started.has(entry.callId) &&
          (!options.live || tool.admission?.status === "valid") &&
          (tool.kind === "read" || this.decisionsByCallId.get(entry.callId)?.decision === "approve"));
        active.started.add(entry.callId); active.projection = false; break;
      }
      case "tool.response": {
        const tool = active?.tools.get(entry.callId);
        valid(active && tool && !active.results.has(entry.callId));
        if (!this.parameterFailure(active, entry)) {
          valid(active.tools.keys().next().value === entry.callId);
          // Historical decisions can precede a business failure without a recorded start.
          if (options.live && entry.status === "failed" && invalidArguments(entry.result)) valid(active.started.has(entry.callId));
        }
        if (entry.status === "completed") {
          valid(!options.live || active.started.has(entry.callId));
          if (tool.kind === "write") valid(this.decisionsByCallId.get(entry.callId)?.decision === "approve");
        }
        if (entry.status === "skipped") {
          valid(!active.started.has(entry.callId));
          if (options.live) {
            const reason = entry.result;
            valid(reason && typeof reason === "object" && !Array.isArray(reason));
            if (reason.code !== "STOPPED") {
              const failedId = reason.failedCallId, decisionGroupCallIds = this.decisionGroupCallIds(entry.callId);
              valid(reason.code === "PREVIOUS_CALL_FAILED" && typeof failedId === "string" && decisionGroupCallIds &&
                decisionGroupCallIds.indexOf(failedId) >= 0 && decisionGroupCallIds.indexOf(failedId) < decisionGroupCallIds.indexOf(entry.callId) &&
                active.started.has(failedId) && active.results.get(failedId)?.status === "failed" &&
                this.decisionsByCallId.get(failedId)?.decision === "approve" && this.decisionsByCallId.get(failedId) === this.decisionsByCallId.get(entry.callId));
            }
          }
        }
        active.projection = false; active.tools.delete(entry.callId); active.results.set(entry.callId, entry); break;
      }
      case "turn.end": {
        valid(active && active.turnSequence === entry.turnSequence && !active.tools.size);
        if (entry.status === "completed") {
          valid(!active.chatRequestId && active.chatResponse?.status === "completed" && active.hasAnswer && !active.hadTools);
          this.context.push(...active.context);
        }
        if (this.services) completed = { startedAt: active.startedAt, terminal: entry, audit: this.audit };
        this.audit = undefined; this.active = undefined; break;
      }
      case "service.audit": {
        valid(active);
        if (entry.service === CHAT_SOURCE) this.chatAudit(entry as ChatAuditEntry, entry.sequence, active, options.live === true);
        else {
          this.turnFacts.observe(entry);
          active.projection = false;
        }
        this.retainAudit(entry); break;
      }
      case "runner.log":
        valid(active); active.projection = false; break;
      case "tool.log":
        valid(active && active.tools.has(entry.callId)); active.projection = false; break;
      default: valid(false);
    }
    this.sequence = entry.sequence; this.updatedAt = entry.at;
    return completed;
  }
  validateHeader(): void { valid(this.sequence >= 1 && this.createdAt); }
}
