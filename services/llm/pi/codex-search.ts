/** Native hosted search shares authentication/HTTP policy with chat, while retaining its own evidence rules. */
import type { Api, Model } from "@earendil-works/pi-ai";
import { modelAbortCode } from "../request-abort.ts";
import type { JsonObject } from "../types.ts";
import { LlmCallError, errorDetails, publicError } from "../errors.ts";
import type { PiReply } from "./types.ts";
import { protectStructuredReply } from "./response-safety.ts";
import { readSearchResponse } from "./search-response.ts";
import { openCodexResponse, type CodexRuntime } from "./codex-http.ts";
export type SearchRuntime = CodexRuntime;

export async function runSearch(runtime: SearchRuntime, model: Model<Api>, body: JsonObject,
  signal: AbortSignal, fetcher: typeof fetch, onWebSearchUsage?: (usage: NonNullable<PiReply["webSearchUsage"]>) => void): Promise<PiReply> {
  const connection = await openCodexResponse(runtime, model, body, signal, fetcher);
  if ("failure" in connection) return connection.failure;
  try {
    const reply = await readSearchResponse(connection.response, signal, onWebSearchUsage);
    return protectStructuredReply(reply, connection.redact);
  } catch (cause) {
    const code = signal.aborted ? modelAbortCode(signal) : cause instanceof LlmCallError ? cause.code : "TRANSPORT";
    return { status: "failed", error: publicError(code), diagnostics: { phase: "request",
      error: Object.fromEntries(Object.entries(errorDetails(cause)).map(([key, value]) => [key, connection.redact(value)])) } };
  }
}
