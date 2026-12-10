/** Provider-independent Responses call interface and chat audit protocol. */
import type { ChatFunctionTool, ChatInputItem, ChatOutputItem } from "./responses.js";
export type { ChatFunctionTool, ChatInputItem, ChatOutputItem } from "./responses.js";

/** Fixed bounds for the caller's tool parameter schemas. */
export const chatParameterLimits = Object.freeze({ bytes: 1_000_000, depth: 128, nodes: 100_000 });

export interface ChatRequest {
  instructions: string;
  input: readonly ChatInputItem[];
  tools: readonly ChatFunctionTool[];
  signal?: AbortSignal;
}
export type ChatError = { code: string; message: string };
export type ChatResult = { status: "completed"; output: readonly ChatOutputItem[] }
  | { status: "failed" | "refused" | "incomplete"; error: ChatError };
export interface ChatModel {
  chat(request: ChatRequest): Promise<ChatResult>;
}
export type ChatAuditEntry =
  | { event: "chat.request"; payload: { callId: string } }
  | { event: "chat.response"; payload: { callId: string } & (
      | { status: "completed" | "cancelled"; error?: never }
      | { status: "failed" | "refused" | "incomplete"; error: ChatError }
    ) };
