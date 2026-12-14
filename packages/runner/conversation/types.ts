/** Public conversation capabilities, independent of transport, provider objects and file handles. */
import type { JsonValue, Operation, Service, SummarizeAudit, ChatAuditEntry, ChatModel } from "@lychee-tools/contract";
import type { JSONSchema7 } from "json-schema";
import type { ClientsOf } from "../job/types.ts";
import type { JobRunner } from "../job/types.ts";
import type { Logger, RunResultFields, ServiceDefinitions } from "../types.ts";
import type { ConversationErrorCode, ConversationRecord, ConversationToolResult, ToolDecision } from "./contracts.ts";
type ChatSummary<C> = NonNullable<C> extends { readonly summarizeAudit: SummarizeAudit<infer R, never> } ? { readonly chat: R } : object;
export type ConversationRunSummary<C = unknown> = Record<string, JsonValue> & ChatSummary<C>;
export type ConversationRunResult<C = unknown> = RunResultFields & {
  conversationId: string; turnSequence: number;
  summary: ConversationRunSummary<C>;
} & ({ status: "completed" | "stopped" } | { status: "failed"; errorCode: ConversationErrorCode; errorMessage: string });
export interface ConversationSummary<C = unknown> {
  conversationId: string;
  createdAt: string;
  updatedAt: string;
  runCount: number;
  latestResult: ConversationRunResult<C> | null;
  /** Published results in ascending turn order; consumers decide how to fold their statistics. */
  results: readonly ConversationRunResult<C>[];
}

type RecordFor<S extends ServiceDefinitions, E extends ChatAuditEntry> = S extends unknown
  ? keyof S extends never ? ConversationRecord<ServiceDefinitions, E> : ConversationRecord<S, E>
  : never;
export interface ConversationReaderHandle<S extends ServiceDefinitions = ServiceDefinitions, E extends ChatAuditEntry = ChatAuditEntry, C = unknown> {
  readonly conversationId: string;
  getSummary(): Promise<ConversationSummary<C>>;
  listRunResults(): Promise<readonly ConversationRunResult<C>[]>;
  subscribeRecords(options: { signal: AbortSignal }): AsyncIterable<RecordFor<S, E>>;
}
export interface Conversation<S extends ServiceDefinitions = ServiceDefinitions, E extends ChatAuditEntry = ChatAuditEntry, C = unknown> extends ConversationReaderHandle<S, E, C> {
  sendMessage(message: { text: string }): Promise<void>;
  decide(decision: ToolDecision): Promise<void>;
  stop(): Promise<void>;
}
export interface ConversationReader<S extends ServiceDefinitions = ServiceDefinitions, E extends ChatAuditEntry = ChatAuditEntry, C = unknown> {
  getConversation(identity: { conversationId: string }): Promise<ConversationReaderHandle<S, E, C> | null>;
  listConversations(): Promise<ConversationSummary<C>[]>;
}
export interface ConversationRunner<S extends ServiceDefinitions = ServiceDefinitions, E extends ChatAuditEntry = ChatAuditEntry, C = unknown> extends ConversationReader<S, E, C> {
  createConversation(): Promise<Conversation<S, E, C>>;
  getConversation(identity: { conversationId: string }): Promise<Conversation<S, E, C> | null>;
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
export interface ConversationRunnerOptions<S extends ServiceDefinitions = ServiceDefinitions, E extends ChatAuditEntry = ChatAuditEntry> {
  recordDirectory: string;
  instructions: string;
  /** Optional trusted clock: adds a short developer time block before each ordinary input. */
  clock?: ConversationClock;
  chatService: Service<ChatModel, E>;
  services: S & { readonly chat?: never };
  tools: readonly ConversationTool<NoInfer<S>>[];
  agent?: AgentOptions<NoInfer<S>>;
  toolAudit?: ToolAuditPolicy;
}
export interface ToolAuditPolicy {
  readonly recheckAfterAck?: Readonly<Record<string, readonly string[]>>;
}
type ReadKeys<S, C> = S extends { readonly operations: infer O }
  ? { [K in keyof O]: O[K] extends { readonly kind: "read" } ? K : never }[keyof O] & keyof C & string
  : keyof C & string;
type ScopedClientMethods<C, KRead extends keyof C> = {
  [K in KRead as K extends "managedWrites" ? never : K]:
    C[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
};
export type ConversationToolClients<S extends ServiceDefinitions> = {
  readonly [K in keyof S]: ScopedClientMethods<NonNullable<ClientsOf<S>[K]>, ReadKeys<NonNullable<S[K]>, NonNullable<ClientsOf<S>[K]>>>;
};
export interface ConversationToolContext<S extends ServiceDefinitions = ServiceDefinitions> {
  readonly abortSignal: AbortSignal;
  readonly logger: Logger;
  readonly clients: ConversationToolClients<S>;
  readonly jobs: Pick<JobRunner, "listJobs" | "listRunResults" | "getRunResult" | "subscribeRecords">;
}
export type ToolArguments = { [key: string]: JsonValue };
export type CaptureWriteFailure = (this: void, cause: unknown) =>
  { readonly result: ToolArguments; readonly retainIfRecordingFailed: boolean } | undefined;
export interface AgentSourcePolicy {
  readonly unavailableMessage?: string;
  readonly captureWriteFailure?: CaptureWriteFailure;
}
export interface SourceLimit {
  readonly maxInFlight: number;
  readonly overflowMessage: string;
}
export interface AgentOptions<S extends ServiceDefinitions = ServiceDefinitions> {
  name: string;
  description: string;
  expose: readonly Extract<keyof S, string>[];
  sources?: Partial<Record<Extract<keyof S, string>, AgentSourcePolicy>>;
  /** Fixed host wall-clock budget, including nested waits. Default 30,000 ms. */
  timeoutMs?: number;
  sourceLimits?: Partial<Record<Extract<keyof S, string>, SourceLimit>>;
  sourceInstructions?: readonly string[];
}
export interface ConversationTool<S extends ServiceDefinitions = ServiceDefinitions> {
  name: string;
  description: string;
  resultSchema: JSONSchema7;
  /** Caller-authored schema, used as-is for declarations and local argument validation. */
  parameters: JSONSchema7;
  kind?: Operation["kind"];
  readonly execute: (arguments_: ToolArguments, context: ConversationToolContext<S>) =>
    ConversationToolResult | Promise<ConversationToolResult>;
}
