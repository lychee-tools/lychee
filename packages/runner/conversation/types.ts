/** Public conversation capabilities, independent of transport, provider objects and file handles. */
import type { AuditCallback, ChatAuditEntry, JsonValue, SummarizeAudit, ChatModel } from "@lychee-tools/contract";
import type { CheckedServiceDefinitions, RunResultFields, ServiceDefinitions } from "../types.ts";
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
export type ChatDefinition<E extends ChatAuditEntry> = Pick<ServiceDefinitions[string], "description" | "audits" | "operations"> & {
  readonly clientFactory: (this: void, audit: AuditCallback<E>) => Promise<ChatModel & Partial<AsyncDisposable>>;
  readonly summarizeAudit?: SummarizeAudit<JsonValue, E>;
};
export interface ConversationRunnerOptions<S extends ServiceDefinitions = ServiceDefinitions> {
  recordDirectory: string;
  instructions: string;
  services: S & NoInfer<CheckedServiceDefinitions<S>> & { readonly chat: ChatDefinition<ChatAuditFor<S>> };
}
