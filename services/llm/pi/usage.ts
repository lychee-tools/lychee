import { LlmCallError } from "../errors.ts";
import { responseByteLimits } from "../limits.ts";
import type { LlmTokenUsage } from "../types.ts";
import { validTokenUsage } from "../usage.ts";

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const has = (value: Record<string, unknown>, key: string) => Object.hasOwn(value, key);
const invalidUsage = () => ({ error: new LlmCallError("TRANSPORT", "Invalid token usage.") });

/** Observe optional usage independently of the terminal business result and identity. */
export function observeTokenUsage(response: Record<string, unknown>): { tokenUsage?: LlmTokenUsage; error?: LlmCallError } {
  if (!has(response, "usage") || response.usage === undefined) return {};
  const usage = response.usage;
  if (!isRecord(usage)) return invalidUsage();
  const inputDetails = has(usage, "input_tokens_details") ? usage.input_tokens_details : undefined;
  const outputDetails = has(usage, "output_tokens_details") ? usage.output_tokens_details : undefined;
  if (inputDetails !== undefined && !isRecord(inputDetails) || outputDetails !== undefined && !isRecord(outputDetails)) return invalidUsage();
  const metric = (source: Record<string, unknown> | undefined, from: string, to: string) =>
    source && has(source, from) ? { [to]: source[from] } : {};
  const tokens = {
    inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
    ...metric(inputDetails, "cached_tokens", "cacheReadTokens"),
    ...metric(inputDetails, "cache_write_tokens", "cacheWriteTokens"),
    ...metric(outputDetails, "reasoning_tokens", "reasoningTokens"),
  };
  return validTokenUsage(tokens) ? { tokenUsage: tokens } : invalidUsage();
}

export function isUsageTerminalEvent(type: unknown): boolean {
  return type === "response.completed" || type === "response.done" || type === "response.incomplete" || type === "response.failed";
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
    if (!isUsageTerminalEvent(event.type)) return;
    if (!isRecord(event.response) || (this.responseId !== undefined && event.response.id !== this.responseId)) {
      throw new LlmCallError("TRANSPORT", "Invalid terminal response identity.");
    }
    this.terminal = true;
    const { tokenUsage, error } = observeTokenUsage(event.response);
    if (error) throw error;
    this.tokenUsage = tokenUsage;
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
