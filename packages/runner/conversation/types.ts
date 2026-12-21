/** Public conversation capabilities, independent of transport, provider objects and file handles. */
import type { JsonValue, Service, SummarizeAudit, ChatModel } from "@lychee-tools/contract";
import type { RunResultFields, ServiceDefinitions } from "../types.ts";
import type { ChatAuditFor, ConversationErrorCode, ConversationRecord, ToolDecision } from "./contracts.ts";
type ChatSummary<S> = S extends { readonly chat: { readonly summarizeAudit: SummarizeAudit<infer R, never> } }
  ? { readonly chat: R } : object;
export type ConversationRunSummary<S extends ServiceDefinitions = ServiceDefinitions> = Record<string, JsonValue> & ChatSummary<S>;
export type ConversationRunResult<S extends ServiceDefinitions = ServiceDefinitions> = RunResultFields & {
  conversationId: string; turnSequence: number;
  summary: ConversationRunSummary<S>;
} & ({ status: "completed" | "stopped" } | { status: "failed"; errorCode: ConversationErrorCode; errorMessage: string });
export interface ConversationSummary<S extends ServiceDefinitions = ServiceDefinitions> {
  conversationId: string;
  createdAt: string;
  updatedAt: string;
  runCount: number;
  latestResult: ConversationRunResult<S> | null;
  /** Published results in ascending turn order; consumers decide how to fold their statistics. */
  results: readonly ConversationRunResult<S>[];
}

export interface ConversationReaderHandle<S extends ServiceDefinitions = ServiceDefinitions> {
  readonly conversationId: string;
  getSummary(): Promise<ConversationSummary<S>>;
  listRunResults(): Promise<readonly ConversationRunResult<S>[]>;
  subscribeRecords(options: { signal: AbortSignal }): AsyncIterable<ConversationRecord<S>>;
}
export interface Conversation<S extends ServiceDefinitions = ServiceDefinitions> extends ConversationReaderHandle<S> {
  sendMessage(message: { text: string }): Promise<void>;
  decide(decision: ToolDecision): Promise<void>;
  stop(): Promise<void>;
}
export interface ConversationReader<S extends ServiceDefinitions = ServiceDefinitions> {
  getConversation(identity: { conversationId: string }): Promise<ConversationReaderHandle<S> | null>;
  listConversations(): Promise<ConversationSummary<S>[]>;
}
export interface ConversationRunner<S extends ServiceDefinitions = ServiceDefinitions> extends ConversationReader<S> {
  createConversation(): Promise<Conversation<S>>;
  getConversation(identity: { conversationId: string }): Promise<Conversation<S> | null>;
  rebuildConversationResults(): Promise<void>;
}
/** Trusted local clock facts only; the host owns time-zone selection and calendar formatting. */
export interface ConversationTimeContext {
  capturedAt: string;
  timeZone: string | null;
  timeZoneSource: string;
  inputLocalDate: string | null;
  capturedLocalDate: string | null;
}
export interface ConversationClock {
  /** Synchronous, bounded local sampling. receivedAt is the persisted turn.user.at. */
  capture(receivedAt: string): ConversationTimeContext;
}
export interface ConversationRunnerOptions<S extends ServiceDefinitions = ServiceDefinitions> {
  recordDirectory: string;
  instructions: string;
  /** Optional trusted clock: adds a short developer time block before each ordinary input. */
  clock?: ConversationClock;
  services: S & { readonly chat: Service<ChatModel, ChatAuditFor<S>> };
}
