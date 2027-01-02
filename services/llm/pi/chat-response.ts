/** Bounded native chat SSE decoding; complete items are ordered by output_index, never by arrival time. */
import { isDeepStrictEqual } from "node:util";
import { modelAbortCode } from "../request-abort.ts";
import { isResponseItemId } from "../chat/input.ts";
import { LlmCallError, publicError } from "../errors.ts";
import { responseByteLimits } from "../limits.ts";
import type { ChatObservations, ChatReply } from "./types.ts";
import type { LlmErrorCode } from "../types.ts";
import { observeTokenUsage } from "./usage.ts";
import type { ModelSettings } from "./settings.ts";

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
function sameCompletedItem(streamed: Record<string, unknown>, terminal: unknown): boolean {
  if (streamed.type !== "function_call" || !object(terminal) || terminal.type !== "function_call") return isDeepStrictEqual(streamed, terminal);
  // Optional IDs are validated separately; the terminal (or the streamed fallback) is kept as received.
  return isDeepStrictEqual({ ...streamed, id: undefined }, { ...terminal, id: undefined });
}
function invalid(message: string): never { throw new LlmCallError("INVALID_OUTPUT", message); }
function upstreamError(value: unknown): LlmErrorCode {
  const code = object(value) ? value.code : undefined;
  if (code === "rate_limit_exceeded" || code === "insufficient_quota") return "RATE_LIMIT";
  if (code === "invalid_api_key" || code === "authentication_error" || code === "token_expired") return "AUTHENTICATION";
  return "TRANSPORT";
}
export async function decodeResponse<Item>(response: Response, signal: AbortSignal, redact: (value: string) => string,
  observe: (value: ChatObservations) => void, settings: ModelSettings, decode: (values: unknown[]) => readonly Item[]): Promise<ChatReply<Item>> {
  const items = new Map<number, Record<string, unknown>>(), started = new Set<number>();
  type Reference = { id?: string; callId?: string; type?: string };
  const references = new Map<number, Reference>(), itemIndexes = new Map<string, number>(), callIndexes = new Map<string, number>();
  function link(index: number, ref: Reference) {
    const prior = references.get(index) ?? {};
    function bind(value: string, previous: string | undefined, indexes: Map<string, number>) {
      if (previous !== undefined && previous !== value || indexes.has(value) && indexes.get(value) !== index) invalid("Conflicting stream item identity.");
      indexes.set(value, index);
    }
    if (ref.type !== undefined && prior.type !== undefined && ref.type !== prior.type) invalid("Conflicting stream item type.");
    if (ref.id !== undefined) bind(ref.id, prior.id, itemIndexes);
    if (ref.callId !== undefined) bind(ref.callId, prior.callId, callIndexes);
    references.set(index, { ...prior, ...ref });
  }
  function linkItem(index: number, item: Record<string, unknown>) {
    const { type, id, call_id } = item;
    if (typeof type !== "string") invalid("Invalid stream item type.");
    if (type === "function_call") {
      if (!isResponseItemId(call_id) || id !== undefined && !isResponseItemId(id)) invalid("Invalid stream function identity.");
      link(index, { type, callId: call_id, ...(id === undefined ? {} : { id }) });
    } else {
      if (!isResponseItemId(id)) invalid("Invalid stream item identity.");
      link(index, { type, id });
    }
  }
  let terminal: Record<string, unknown> | undefined, terminalType = "", responseId: string | undefined;
  let lineParts: string[] = [], skipLf = false, frame: string[] = [], total = 0;
  let usage: ChatObservations = {};
  function handle(data: string) {
    if (data === "[DONE]") return;
    let event: unknown;
    try { event = JSON.parse(data); } catch { throw new LlmCallError("TRANSPORT", "Invalid chat SSE JSON."); }
    if (!object(event) || typeof event.type !== "string") invalid("Invalid chat event.");
    if (terminal) invalid("Unexpected event after terminal response.");
    if (event.type === "response.created") {
      if (responseId !== undefined || !object(event.response) || typeof event.response.id !== "string" || !event.response.id) invalid("Invalid response identity.");
      responseId = event.response.id;
    }
    const added = event.type === "response.output_item.added", done = event.type === "response.output_item.done";
    if (added || done || Object.hasOwn(event, "output_index")) {
      const index = event.output_index;
      if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) invalid("Invalid stream item index.");
      if (items.has(index)) invalid("Event after completed output item.");
      if (added || done) {
        if (!object(event.item)) invalid("Invalid stream item.");
        linkItem(index, event.item);
        if (added) {
          if (started.has(index)) invalid("Duplicate output start.");
          started.add(index);
        } else items.set(index, event.item);
      } else {
        if (!isResponseItemId(event.item_id)) invalid("Invalid stream item identity.");
        link(index, { id: event.item_id });
      }
    }
    if (["response.completed", "response.done", "response.failed", "response.incomplete", "response.cancelled"].includes(event.type)) {
      if (!object(event.response) || typeof event.response.id !== "string" || !event.response.id
        || responseId !== undefined && event.response.id !== responseId) invalid("Invalid terminal identity.");
      terminal = event.response; terminalType = event.type;
      const { tokenUsage } = observeTokenUsage(terminal);
      if (tokenUsage) usage = { tokenUsage };
    }
    if (event.type === "error") throw new LlmCallError(upstreamError(event.error ?? event), "Chat stream reported an upstream error.");
    observe(usage);
  }
  function line(value: string) {
    if (value === "") { if (frame.length) handle(frame.join("\n")); frame = []; }
    else if (value.startsWith("data:")) frame.push(value.slice(5).replace(/^ /, ""));
  }
  function consume(chunk: string, eof = false) {
    // Scan each incoming character once; an unterminated long SSE line does not rescan an ever-growing prefix.
    let start = skipLf && chunk.startsWith("\n") ? 1 : 0;
    if (chunk.length) skipLf = false;
    for (let index = start; index < chunk.length; index++) {
      if (chunk[index] !== "\r" && chunk[index] !== "\n") continue;
      if (index > start) lineParts.push(chunk.slice(start, index));
      line(lineParts.join("")); lineParts = [];
      if (chunk[index] === "\r") {
        if (chunk[index + 1] === "\n") index++;
        else if (index === chunk.length - 1) skipLf = true;
      }
      start = index + 1;
    }
    if (start < chunk.length) lineParts.push(chunk.slice(start));
    if (eof) { if (lineParts.length) line(lineParts.join("")); lineParts = []; line(""); }
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancel = () => { void reader?.cancel().catch(() => {}); };
  try {
    if (!response.body) throw new LlmCallError("TRANSPORT", "Missing chat response body.");
    reader = response.body.getReader(); signal.addEventListener("abort", cancel, { once: true });
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (true) {
      signal.throwIfAborted(); const { done, value } = await reader.read(); if (done) break;
      total += value.byteLength; if (total > responseByteLimits.chat) throw new LlmCallError("TRANSPORT", "Chat response exceeds byte limit.");
      consume(decoder.decode(value, { stream: true }));
    }
    consume(decoder.decode(), true); signal.throwIfAborted();
    if (!terminal) return { ...usage, status: "incomplete", error: publicError("INCOMPLETE", "chat") };
    const details = object(terminal.incomplete_details) ? terminal.incomplete_details : {};
    const native = Array.isArray(terminal.output) ? terminal.output : [];
    const ordered = [...items.entries()].sort(([a], [b]) => a - b);
    const evidence = [...native, ...ordered.map(([, item]) => item)];
    const refused = terminal.status === "refused" || details.reason === "content_filter"
      || evidence.some(item => object(item) && Array.isArray(item.content) && item.content.some(part => object(part) && part.type === "refusal"));
    if (refused) return { ...usage, status: "refused", error: publicError("REFUSED", "chat") };
    if (terminalType === "response.failed" || terminal.status === "failed") return { ...usage, status: "failed", error: publicError(upstreamError(terminal.error), "chat") };
    if (terminalType === "response.cancelled" || terminal.status === "cancelled") return { ...usage, status: "cancelled" };
    if (terminalType === "response.incomplete" || terminal.status === "incomplete") return { ...usage, status: "incomplete", error: publicError("INCOMPLETE", "chat") };
    if (terminal.status !== "completed" || !Array.isArray(terminal.output)) invalid("Missing completed chat output.");
    let values: unknown[];
    if (native.length) {
      for (const [index, item] of ordered) if (!sameCompletedItem(item, native[index])) invalid("Terminal and completed output conflict.");
      values = native;
    } else {
      if (!responseId || ordered.some(([index], offset) => index !== offset)) invalid("Incomplete output item sequence.");
      values = ordered.map(([, item]) => item);
    }
    for (const index of references.keys()) if (!object(values[index])) invalid("An observed output item never completed.");
    for (const [index, item] of values.entries()) {
      if (!object(item)) invalid("Invalid output item.");
      linkItem(index, item);
    }
    if (terminal.model !== undefined && terminal.model !== settings.model) invalid("Unexpected response model identity.");
    const output = decode(values);
    const encoded = JSON.stringify(output);
    // Never rewrite opaque replay data and call it a valid response. Reject credential echoes instead.
    if (redact(encoded) !== encoded) throw new LlmCallError("TRANSPORT", "Unsafe credential echo in response.");
    return { ...usage, status: "completed", output };
  } catch (cause) {
    cancel();
    return { ...usage, status: "failed",
      error: publicError(signal.aborted ? modelAbortCode(signal) : cause instanceof LlmCallError ? cause.code : "TRANSPORT", "chat") };
  } finally { signal.removeEventListener("abort", cancel); reader?.releaseLock(); observe(usage); }
}
