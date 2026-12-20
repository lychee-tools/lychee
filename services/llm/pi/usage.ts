import { LlmCallError } from "../errors.ts";
import { responseByteLimits } from "../limits.ts";
import type { LlmTokenUsage } from "../types.ts";

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const has = (value: Record<string, unknown>, key: string) => Object.hasOwn(value, key);
function safeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new LlmCallError("TRANSPORT", "Invalid token usage.");
  return value as number;
}
function optionalInteger(target: LlmTokenUsage, key: keyof LlmTokenUsage, source: Record<string, unknown>, sourceKey: string): void {
  if (has(source, sourceKey)) (target as Record<string, number>)[key] = safeInteger(source[sourceKey]);
}

/** Normalize a raw OpenAI Responses usage object without inventing SDK default fields. */
export function tokenUsageFromOpenAiResponse(response: Record<string, unknown>): LlmTokenUsage | undefined {
  if (!has(response, "usage")) return undefined;
  const usage = response.usage;
  if (usage === undefined) return undefined;
  if (!isRecord(usage)) throw new LlmCallError("TRANSPORT", "Invalid token usage.");
  const result: LlmTokenUsage = { inputTokens: safeInteger(usage.input_tokens), outputTokens: safeInteger(usage.output_tokens) };
  const inputDetails = has(usage, "input_tokens_details") ? usage.input_tokens_details : undefined;
  if (inputDetails !== undefined) {
    if (!isRecord(inputDetails)) throw new LlmCallError("TRANSPORT", "Invalid token usage.");
    optionalInteger(result, "cacheReadTokens", inputDetails, "cached_tokens");
    optionalInteger(result, "cacheWriteTokens", inputDetails, "cache_write_tokens");
  }
  const outputDetails = has(usage, "output_tokens_details") ? usage.output_tokens_details : undefined;
  if (outputDetails !== undefined) {
    if (!isRecord(outputDetails)) throw new LlmCallError("TRANSPORT", "Invalid token usage.");
    optionalInteger(result, "reasoningTokens", outputDetails, "reasoning_tokens");
  }
  if ((result.cacheReadTokens ?? 0) + (result.cacheWriteTokens ?? 0) > result.inputTokens
    || (result.reasoningTokens ?? 0) > result.outputTokens) throw new LlmCallError("TRANSPORT", "Invalid token usage.");
  return result;
}

class ResponsesUsageObserver {
  private pending = "";
  private frame: string[] = [];
  private total = 0;
  private disabled = false;
  private responseId: string | undefined;
  private terminal = false;
  tokenUsage: LlmTokenUsage | undefined;
  error: LlmCallError | undefined;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });

  consume(value: Uint8Array): void {
    if (this.disabled) return;
    try {
      this.total += value.byteLength;
      if (this.total > responseByteLimits.usageObservation) throw new LlmCallError("TRANSPORT", "Token usage observation exceeds the byte limit.");
      this.consumeText(this.decoder.decode(value, { stream: true }));
    } catch (error) { this.fail(error); }
  }
  finish(): void {
    if (this.disabled) return;
    try { this.consumeText(this.decoder.decode(), true); }
    catch (error) { this.fail(error); }
  }
  private fail(error: unknown): void {
    this.error = error instanceof LlmCallError ? error : new LlmCallError("TRANSPORT", "Invalid response usage stream.");
    this.disabled = true;
    this.pending = ""; this.frame = [];
  }
  private consumeText(chunk: string, eof = false): void {
    this.pending += chunk;
    while (true) {
      const index = this.pending.search(/[\r\n]/);
      if (index < 0 || (!eof && this.pending[index] === "\r" && index === this.pending.length - 1)) break;
      const width = this.pending[index] === "\r" && this.pending[index + 1] === "\n" ? 2 : 1;
      this.line(this.pending.slice(0, index)); this.pending = this.pending.slice(index + width);
    }
    if (eof && this.pending) { this.line(this.pending); this.pending = ""; }
    if (eof) this.line("");
  }
  private line(value: string): void {
    if (value === "") {
      if (this.frame.length) this.handle(this.frame.join("\n"));
      this.frame = [];
    } else if (value.startsWith("data:")) this.frame.push(value.slice(5).replace(/^ /, ""));
  }
  private handle(data: string): void {
    if (data === "[DONE]") return;
    const event = JSON.parse(data) as unknown;
    if (!isRecord(event) || typeof event.type !== "string") throw new LlmCallError("TRANSPORT", "Invalid response usage event.");
    if (this.terminal) throw new LlmCallError("TRANSPORT", "Unexpected event after the response terminal.");
    if (event.type === "response.created") {
      if (!isRecord(event.response) || typeof event.response.id !== "string" || !event.response.id
        || (this.responseId !== undefined && this.responseId !== event.response.id)) throw new LlmCallError("TRANSPORT", "Invalid response identity.");
      this.responseId = event.response.id;
    }
    if (!["response.completed", "response.done", "response.incomplete", "response.failed"].includes(event.type)) return;
    if (!isRecord(event.response) || (this.responseId !== undefined && event.response.id !== this.responseId)) {
      throw new LlmCallError("TRANSPORT", "Invalid terminal response identity.");
    }
    this.terminal = true;
    this.tokenUsage = tokenUsageFromOpenAiResponse(event.response);
  }
}

/** Observe terminal Responses SSE usage while forwarding the same body to the SDK. */
export function observingUsageFetch(fetcher: typeof fetch, observed: ResponsesUsageObserver): typeof fetch {
  return async (input, init) => {
    const response = await fetcher(input, init);
    const contentType = response.headers.get("content-type");
    if (!response.body || !response.ok || (contentType && contentType.split(";")[0].trim().toLowerCase() !== "text/event-stream")) return response;
    const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) { observed.consume(chunk); controller.enqueue(chunk); },
      flush() { observed.finish(); },
    }));
    return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

export function createResponsesUsageObserver() { return new ResponsesUsageObserver(); }
