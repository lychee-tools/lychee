import { LlmCallError, errorDetails, publicError } from "../errors.ts";
import { modelAbortCode } from "../request-abort.ts";
import { responseByteLimits } from "../limits.ts";
import type { PiReply } from "./types.ts";
import { parseOutput } from "./structured-output.ts";
import { isUsageTerminalEvent, observeTokenUsage } from "./usage.ts";

type ObjectValue = Record<string, unknown>;
export const isRecord = (value: unknown): value is ObjectValue => value !== null && typeof value === "object" && !Array.isArray(value);
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown): string => typeof value === "string" ? value : "";
function source(value: unknown): { title: string; url: string } | undefined {
  if (!isRecord(value) || typeof value.url !== "string" || !value.url.isWellFormed()) return;
  let url: URL;
  try { url = new URL(value.url); } catch { return; }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
  const title = typeof value.title === "string" && value.title.isWellFormed() && value.title.trim() ? value.title : value.url;
  return { title, url: value.url };
}
/** Only selected content fields are audited; encrypted reasoning, signatures and arbitrary envelopes stay out. */
function selectItem(item: ObjectValue): ObjectValue {
  if (item.type === "web_search_call") {
    const action = isRecord(item.action) ? item.action : {};
    return { type: item.type, id: text(item.id), status: text(item.status), action: {
      type: text(action.type), query: text(action.query), queries: array(action.queries).filter(q => typeof q === "string"),
      url: text(action.url), sources: array(action.sources).map(source).filter(Boolean),
    } };
  }
  return { type: text(item.type), id: text(item.id), role: text(item.role), status: text(item.status), phase: text(item.phase),
    content: array(item.content).filter(isRecord).filter(part => ["output_text", "refusal"].includes(text(part.type))).map(part => ({
      type: part.type, text: text(part.text), refusal: text(part.refusal),
      annotations: array(part.annotations).filter(isRecord).filter(a => a.type === "url_citation").map(source).filter(Boolean),
    })) };
}
function identity(response: ObjectValue) {
  return {
    ...(typeof response.id === "string" ? { responseId: response.id } : {}),
    ...(typeof response.model === "string" ? { model: response.model } : {}),
  };
}
function searchUsage(items: Iterable<ObjectValue>, terminalComplete: boolean, eventIds: Iterable<string>): { searchCalls: number; complete: boolean } | undefined {
  const byId = new Map<string, { count: boolean; incomplete: boolean }>();
  const seenEvents = new Set(eventIds);
  let incomplete = seenEvents.delete("");
  for (const item of items) {
    if (item.type !== "web_search_call") continue;
    const id = text(item.id);
    if (!id) { incomplete = true; continue; }
    const action = isRecord(item.action) ? item.action : undefined;
    const type = action ? text(action.type) : "";
    const previous = byId.get(id);
    const current = { count: type === "search", incomplete: !["search", "open_page", "find_in_page"].includes(type) || item.status !== "completed" };
    if (previous) {
      current.count ||= previous.count;
      current.incomplete ||= previous.incomplete || previous.count !== (type === "search");
    }
    byId.set(id, current);
  }
  let searchCalls = 0;
  for (const [id, state] of byId) {
    if (state.count) searchCalls++;
    if (state.incomplete) incomplete = true;
    seenEvents.delete(id);
  }
  if (seenEvents.size) incomplete = true;
  const complete = terminalComplete && !incomplete;
  return searchCalls > 0 || complete || incomplete ? { searchCalls, complete } : undefined;
}

/** Bounded, incremental SSE parsing. EOF without a terminal event is incomplete, even after valid-looking JSON. */
export async function readSearchResponse(response: Response, signal: AbortSignal,
  onWebSearchUsage?: (usage: { searchCalls: number; complete: boolean }) => void): Promise<PiReply> {
  const items = new Map<string, ObjectValue>();
  const searchEvents: ObjectValue[] = [];
  let terminal: ObjectValue | undefined, terminalType = "", partialText = "", total = 0, pending = "", frame: string[] = [];
  let responseId: string | undefined, outputOrigin = "terminal", unboundCompletedItem = false;
  let completedItems: ObjectValue[] = [], streamError: ObjectValue | undefined;
  let metadata: ReturnType<typeof identity> & Pick<PiReply, "tokenUsage"> = {};
  let usageError: LlmCallError | undefined;
  const observedSearchItems: ObjectValue[] = [];
  const eventIds = () => searchEvents.map(event => text(event.item_id));
  const currentWebUsage = (terminalComplete = false) => searchUsage(observedSearchItems, terminalComplete, eventIds());
  const publishWebUsage = (terminalComplete = false) => { const usage = currentWebUsage(terminalComplete); if (usage) onWebSearchUsage?.(usage); return usage; };
  const diagnostics = () => ({ httpStatus: response.status, content: [...items.values()].map(selectItem), completedItems, searchEvents, partialText, outputOrigin, applySearchFacts: observedSearchItems.map(selectItem),
    ...(streamError ? { streamError } : {}),
    ...(usageError ? { tokenUsageObservationError: errorDetails(usageError) } : {}),
    ...(isRecord(terminal?.error) ? { upstreamError: { code: text(terminal.error.code), message: text(terminal.error.message) } } : {}),
  });
  const handle = (data: string) => {
    if (data === "[DONE]") return;
    let event: unknown;
    try { event = JSON.parse(data); } catch { throw new LlmCallError("TRANSPORT", "Invalid JSON in search event stream."); }
    if (!isRecord(event) || typeof event.type !== "string") throw new LlmCallError("TRANSPORT", "Invalid search event.");
    if (terminal) throw new LlmCallError("INVALID_OUTPUT", "Received another event after the terminal search response.");
    if (event.type === "response.created") {
      if (!isRecord(event.response) || typeof event.response.id !== "string" || !event.response.id
        || (responseId !== undefined && responseId !== event.response.id)) throw new LlmCallError("INVALID_OUTPUT", "Invalid search response identity.");
      responseId = event.response.id;
    }
    if (event.type.startsWith("response.web_search_call.")) searchEvents.push({ type: event.type, item_id: text(event.item_id) });
    if (event.type === "response.output_text.delta" && typeof event.delta === "string") partialText += event.delta;
    if (event.type === "response.output_item.done") {
      if (!isRecord(event.item) || typeof event.item.id !== "string") throw new LlmCallError("INVALID_OUTPUT", "Invalid completed response item.");
      if (items.has(event.item.id)) throw new LlmCallError("INVALID_OUTPUT", "Repeated completed response item.");
      items.set(event.item.id, event.item);
      if (responseId === undefined) unboundCompletedItem = true;
      if (event.item.type === "web_search_call") { observedSearchItems.push(event.item); publishWebUsage(false); }
    }
    if (isUsageTerminalEvent(event.type)) {
      if (!isRecord(event.response)) throw new LlmCallError("INVALID_OUTPUT", "Invalid terminal search response.");
      const candidate = event.response;
      const failedTerminal = ["response.failed", "response.incomplete"].includes(event.type);
      if (responseId !== undefined && candidate.id !== responseId) throw new LlmCallError("INVALID_OUTPUT", "Search response identity changed.");
      terminal = candidate; terminalType = event.type;
      const { tokenUsage, error } = observeTokenUsage(candidate);
      metadata = { ...identity(candidate), ...(tokenUsage ? { tokenUsage } : {}) };
      usageError = error;
      if (!Array.isArray(candidate.output) && !failedTerminal) throw new LlmCallError("INVALID_OUTPUT", "Missing terminal response output.");
      completedItems = [...items.values()].map(selectItem);
      // Codex sends complete items before a compact terminal with output: []. Bind reconstruction to that response.
      const fromEvents = !failedTerminal && terminal.status === "completed" && Array.isArray(terminal.output) && !terminal.output.length
        && !unboundCompletedItem && responseId !== undefined && terminal.id === responseId;
      outputOrigin = fromEvents ? "completed_events" : "terminal";
      if (!fromEvents) items.clear();
      for (const item of array(terminal.output)) {
        if (!isRecord(item) || typeof item.id !== "string") throw new LlmCallError("INVALID_OUTPUT", "Invalid terminal response item.");
        if (item.type === "web_search_call") { observedSearchItems.push(item); publishWebUsage(false); }
        if (items.has(item.id)) throw new LlmCallError("INVALID_OUTPUT", "Duplicate item in terminal output.");
        items.set(item.id, item);
      }
    }
    if (event.type === "error") {
      streamError = { code: text(event.code), message: text(event.message) };
      throw new LlmCallError("TRANSPORT", "Upstream search stream reported an error.");
    }
  };
  const line = (value: string) => {
    if (value === "") {
      if (frame.length) handle(frame.join("\n"));
      frame = [];
    } else if (value.startsWith("data:")) frame.push(value.slice(5).replace(/^ /, ""));
  };
  const consume = (chunk: string, eof = false) => {
    pending += chunk;
    while (true) {
      const index = pending.search(/[\r\n]/);
      if (index < 0 || (!eof && pending[index] === "\r" && index === pending.length - 1)) break;
      const width = pending[index] === "\r" && pending[index + 1] === "\n" ? 2 : 1;
      line(pending.slice(0, index)); pending = pending.slice(index + width);
    }
    if (eof && pending) { line(pending); pending = ""; }
    if (eof) line("");
  };
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancel = () => { void reader?.cancel().catch(() => {}); };
  try {
    if (!response.body) throw new LlmCallError("TRANSPORT", "Search response body is missing.");
    reader = response.body.getReader();
    signal.addEventListener("abort", cancel, { once: true });
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > responseByteLimits.search) throw new LlmCallError("TRANSPORT", "Search response exceeds the byte limit.");
      consume(decoder.decode(value, { stream: true }));
    }
    consume(decoder.decode(), true);
    // Cancelling the reader can resolve read() with done rather than reject it.
    signal.throwIfAborted();
    if (!terminal) {
      const webSearchUsage = publishWebUsage(false);
      return { status: "incomplete", error: publicError("INCOMPLETE"), diagnostics: diagnostics(),
        ...(webSearchUsage ? { webSearchUsage } : {}) };
    }
    const content = [...items.values()];
    const details = isRecord(terminal.incomplete_details) ? terminal.incomplete_details : {};
    // A populated terminal is authoritative; a compact one can only use bound completed items.
    const evidenceComplete = ["response.completed", "response.done"].includes(terminalType)
      && terminal.status === "completed" && items.size > 0
      && observedSearchItems.every(item => items.get(text(item.id))?.type === "web_search_call");
    const webSearchUsage = publishWebUsage(evidenceComplete);
    const base = { ...metadata, ...(webSearchUsage ? { webSearchUsage } : {}),
      diagnostics: { ...diagnostics(), stopReason: text(terminal.status), incompleteReason: text(details.reason) } };
    const refused = content.some(item => array(item.content).some(part => isRecord(part) && part.type === "refusal"));
    if (refused || terminal.status === "refused" || details.reason === "content_filter") return { ...base, status: "refused", error: publicError("REFUSED") };
    if (terminalType === "response.failed" || terminal.status === "failed") return { ...base, status: "failed", error: publicError("TRANSPORT") };
    if (terminalType === "response.incomplete" || terminal.status === "incomplete") return { ...base, status: "incomplete", error: publicError("INCOMPLETE") };
    if (terminal.status !== "completed") return { ...base, status: "failed", error: publicError("INVALID_OUTPUT") };
    const searches = content.filter(item => item.type === "web_search_call");
    const unexpectedTool = content.some(item => !["web_search_call", "message", "reasoning"].includes(text(item.type)));
    if (!searches.some(item => item.status === "completed") || searches.some(item => item.status !== "completed") || unexpectedTool) {
      return { ...base, status: "failed", error: publicError("INVALID_OUTPUT") };
    }
    const message = content.filter(item => item.type === "message" && item.role === "assistant" && item.phase !== "commentary").at(-1);
    const parts = array(message?.content);
    if (!message || message.status !== "completed" || !parts.length || parts.some(part => !isRecord(part) || part.type !== "output_text" || typeof part.text !== "string")) {
      return { ...base, status: "failed", error: publicError("INVALID_OUTPUT") };
    }
    const found = new Map<string, { title: string; url: string }>();
    const add = (candidate: unknown) => { const s = source(candidate); if (s && !found.has(s.url)) found.set(s.url, s); };
    for (const item of content.filter(item => item.type === "message")) for (const part of array(item.content).filter(isRecord)) {
      for (const annotation of array(part.annotations).filter(isRecord)) if (annotation.type === "url_citation") add(annotation);
    }
    for (const item of searches) for (const candidate of array(isRecord(item.action) ? item.action.sources : undefined)) add(candidate);
    try {
      const output = parseOutput(parts.map(part => (part as ObjectValue).text).join(""));
      return { ...base, status: "completed", output, sources: [...found.values()] };
    } catch { return { ...base, status: "failed", error: publicError("INVALID_OUTPUT") }; }
  } catch (error) {
    // Cancel without awaiting an uncooperative stream; the common client bounds even ignored abort signals.
    cancel();
    const webSearchUsage = publishWebUsage(false);
    return { ...metadata, ...(webSearchUsage ? { webSearchUsage } : {}), status: "failed", error: publicError(signal.aborted ? modelAbortCode(signal) : error instanceof LlmCallError ? error.code : "TRANSPORT"),
      diagnostics: { ...diagnostics(), error: errorDetails(error) } };
  } finally { signal.removeEventListener("abort", cancel); reader?.releaseLock(); }
}
