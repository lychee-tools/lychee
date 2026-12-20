/** Native chat audit evidence extends the shared Responses call protocol. */
import type { ChatAuditEntry } from "@lychee-tools/contract";
import type { TokenUsage } from "../usage.ts";

type RequestMetadata = { provider: string; model: string; timeoutMs: number; instructionsSha256: string; toolsSha256: string };
type ResponseMetadata = { elapsedMs: number; tokenUsage?: TokenUsage };
type WithMetadata<E extends ChatAuditEntry> = E extends ChatAuditEntry
  ? { event: E["event"]; payload: E["payload"] & (E["event"] extends "chat.request" ? RequestMetadata : ResponseMetadata) }
  : never;
export type LlmChatAuditEntry = WithMetadata<ChatAuditEntry>;
export type { ChatError, ChatModel, ChatOutputItem, ChatRequest, ChatResult } from "@lychee-tools/contract";
