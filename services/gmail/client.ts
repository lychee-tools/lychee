import { randomUUID } from "node:crypto";
import { bodyText, headers } from "./body.js";
import { captureAudit, notify } from "./audit.js";
import { startDeadline } from "./deadline.js";
import { GmailError, GmailAuditError, fail } from "./errors.js";
import { createRetryBudget } from "./retry.js";
import type { MailTransport } from "./transport.js";
import type { GmailClient, GmailClientOptions, GmailMessage, GmailThreadSummary, GmailRequestRecord, GmailResponseRecord } from "./types.js";
import { requestArgument, list, nonempty, optionalText, record } from "./values.js";

const searchTimeoutMs = 120_000;

function parse<T>(action: () => T): T {
  try { return action(); }
  catch (error) {
    if (error instanceof GmailError) throw error;
    return fail("INVALID_RESPONSE");
  }
}

function summary(value: unknown): GmailThreadSummary {
  const thread = record(value), id = nonempty(thread.id), messages = list(thread.messages);
  if (!messages.length) fail("INVALID_RESPONSE");
  const seen = new Set<string>(), subjects = new Set<string>();
  let date = "", snippet = "";
  for (const value of messages) {
    const message = record(value), messageId = nonempty(message.id);
    if (nonempty(message.threadId) !== id || seen.has(messageId)) fail("INVALID_RESPONSE");
    seen.add(messageId);
    const payload = message.payload === undefined ? {} : record(message.payload);
    const selected = new Map<string, string>();
    for (const value of list(payload.headers ?? [])) {
      const header = record(value), name = optionalText(header.name).toLowerCase();
      if ((name === "subject" || name === "date") && !selected.has(name)) selected.set(name, optionalText(header.value));
    }
    subjects.add(selected.get("subject") ?? "");
    date = selected.get("date") ?? ""; snippet = optionalText(message.snippet);
  }
  return { threadId: id, messageCount: messages.length, subjects: [...subjects], date, snippet };
}
function page(value: unknown) {
  const source = record(value);
  return {
    threads: list(source.threads).map(summary),
    cursor: source.nextPageToken == null ? "" : optionalText(source.nextPageToken),
  };
}
function messages(value: unknown, threadId: string): GmailMessage[] {
  const source = record(value);
  if (nonempty(source.id) !== threadId) fail("INVALID_RESPONSE");
  const rows = list(source.messages), seen = new Set<string>();
  if (!rows.length) fail("INVALID_RESPONSE");
  // Validate every identity before parsing any body, including messages after a broken one.
  const captured = rows.map(value => {
    const message = record(value), id = nonempty(message.id);
    if (nonempty(message.threadId) !== threadId || seen.has(id)) fail("INVALID_RESPONSE");
    seen.add(id);
    return { id, payload: record(message.payload === undefined ? {} : message.payload) };
  });
  return captured.map(({ id, payload }) => {
    const h = headers(payload);
    return { messageId: id, threadId, subject: h.get("subject") ?? "", from: h.get("from") ?? "",
      to: h.get("to") ?? "", date: h.get("date") ?? "", text: bodyText(payload) };
  });
}

/** Pair business calls with their audit records and drain admitted work on disposal. */
export function bindClient(transport: MailTransport, options: GmailClientOptions = {}): GmailClient {
  const audit = captureAudit(options);
  let accepting = true, disposal: Promise<void> | undefined;
  const operations = new Set<Promise<unknown>>(), faults: unknown[] = [];
  function track<T>(invoke: () => Promise<T>): Promise<T> {
    const completion = Promise.withResolvers<void>();
    const settled = () => { operations.delete(completion.promise); completion.resolve(); };
    let promise: Promise<T>;
    try {
      if (!accepting) throw Object.assign(new Error("Gmail client is closed."), { code: "CONTEXT_CLOSED" });
      // Audit callbacks may synchronously dispose this client before invoke returns.
      operations.add(completion.promise);
      promise = invoke();
    } catch (cause) { promise = Promise.reject(cause); }
    void promise.then(settled, cause => {
      if (cause instanceof GmailAuditError) faults.push(cause);
      settled();
    });
    return promise;
  }
  function dispose(): Promise<void> {
    accepting = false;
    return disposal ??= (async () => {
      await Promise.allSettled([...operations]);
      if (faults.length) throw new AggregateError(faults, "Gmail audit failed during this client's lifetime.");
    })();
  }
  async function search(query: string): Promise<GmailThreadSummary[]> {
    const budget = startDeadline(searchTimeoutMs), backoff = createRetryBudget();
    try {
      const found = new Map<string, GmailThreadSummary>(), cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        budget.check();
        const reply = await transport.searchPage(query, cursor, budget, backoff);
        budget.check();
        const next = parse(() => page(reply));
        for (const thread of next.threads) {
          const previous = found.get(thread.threadId);
          if (previous) previous.messageCount = Math.max(previous.messageCount, thread.messageCount);
          else found.set(thread.threadId, thread);
        }
        cursor = next.cursor || undefined;
        if (cursor) {
          if (!cursor.trim() || cursors.has(cursor)) fail("INVALID_RESPONSE");
          cursors.add(cursor);
        }
      } while (cursor);
      const rows = [...found.values()];
      budget.check();
      return rows;
    } finally { budget.stop(); }
  }
  async function thread(id: string): Promise<GmailMessage[]> {
    const reply = await transport.getThread(id);
    return parse(() => messages(reply, id));
  }
  async function call(operation: "search", value: unknown, count: number): Promise<GmailThreadSummary[]>;
  async function call(operation: "thread", value: unknown, count: number): Promise<GmailMessage[]>;
  async function call(operation: "search" | "thread", value: unknown, count: number): Promise<GmailThreadSummary[] | GmailMessage[]> {
    const callId = audit ? randomUUID() : "", started = performance.now();
    const metadata = () => ({ elapsedMs: Math.max(0, Math.round(performance.now() - started)) });
    async function failed(cause: unknown): Promise<never> {
      const error = cause instanceof GmailError ? cause : new GmailError("READ_FAILED");
      const record = { callId, operation, metadata: metadata(),
        response: { status: "failed", error: { code: error.code, message: error.message } } } as GmailResponseRecord;
      await notify(audit, { event: "gmail.response", payload: record });
      throw error;
    }
    let input: string;
    try { input = requestArgument(operation, value, count); }
    catch (cause) { return failed(cause); }
    const request: GmailRequestRecord = operation === "search"
      ? { callId, operation, request: { query: input } }
      : { callId, operation, request: { threadId: input } };
    await notify(audit, { event: "gmail.request", payload: request });
    let result: GmailThreadSummary[] | GmailMessage[], record: GmailResponseRecord;
    try {
      if (operation === "search") {
        const rows = await search(input); result = rows;
        record = { callId, operation, metadata: metadata(), response: { status: "completed",
          result: rows.map(({ threadId, messageCount, subjects }) => ({ threadId, messageCount, subjects })) } };
      } else {
        const rows = await thread(input); result = rows;
        record = { callId, operation, metadata: metadata(), response: { status: "completed",
          result: rows.map(({ messageId, threadId, subject }) => ({ messageId, threadId, subject })) } };
      }
    } catch (cause) { return failed(cause); }
    await notify(audit, { event: "gmail.response", payload: record });
    return result;
  }
  return {
    search(input) { return track(() => call("search", input, arguments.length)); },
    thread(input) { return track(() => call("thread", input, arguments.length)); },
    [Symbol.asyncDispose]: dispose,
  };
}
