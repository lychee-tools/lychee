/** Concrete Codex request preparation and parsed results, before public validation/auditing. */
import type { JsonObject, LlmGenerateRequest, LlmGenerateResponse, LlmMetadata, LlmRequestRecord, LlmSearchRequest, LlmSearchResponse } from "../types.ts";
import type { ChatResult } from "../chat/types.ts";

export type StructuredCall =
  | { operation: "generate"; request: LlmGenerateRequest }
  | { operation: "search"; request: LlmSearchRequest };
/** Preparation is synchronous; send starts SDK initialization only after the request audit. */
export type PreparedRequest = {
  record: Pick<LlmRequestRecord, "provider" | "model" | "parameters">;
  send(options: { signal: AbortSignal; timeoutMs: number }): Promise<PiReply>;
  timeoutReply?: () => PiReply | undefined;
};
/** completed is a candidate until the client's outputSchema validation succeeds. */
export type PiReply = LlmGenerateResponse & Omit<LlmMetadata, "elapsedMs"> & {
  sources?: Extract<LlmSearchResponse, { status: "completed" }>["sources"];
  diagnostics?: JsonObject;
};
export type ChatObservations = Pick<LlmMetadata, "tokenUsage">;
export type ChatReply<Item> = (Exclude<ChatResult, { status: "completed" }>
  | { status: "cancelled" } | { status: "completed"; output: readonly Item[] }) & ChatObservations;
export type PreparedChat<Item> = {
  send(options: { signal: AbortSignal; timeoutMs: number }): Promise<ChatReply<Item>>;
  /** A detached snapshot of already received evidence, not a completed response. */
  observations(): ChatObservations;
};
