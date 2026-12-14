/** Shared audit reduction and JSON boundary for all result publishers. */
import { isPromise, isProxy } from "node:util/types";
import { error, withCleanup } from "./errors.ts";
import { captureSummary } from "./result-summary.ts";
import type { CapturedAuditServices } from "./service-definitions.ts";
import type { AuditEntry, JsonValue, SummarizeAudit } from "@lychee-tools/contract";

export async function summarizeAudits(services: CapturedAuditServices,
  entries: (source: string, assertOpen: () => void) => AsyncGenerator<AuditEntry>, check: () => Promise<void> = async () => {}): Promise<Record<string, JsonValue>> {
  let summary: Record<string, JsonValue> = {};
  for (const [source, { summarizeAudit }] of Object.entries(services)) {
    if (!summarizeAudit) continue;
    const captured = await calculate(assertOpen => entries(source, assertOpen), summarizeAudit, check);
    Object.defineProperty(summary, source, { value: captured, enumerable: true, configurable: true, writable: true });
    // The entire mapping, including names and container, shares one budget.
    summary = captureSummary(summary);
  }
  await check();
  return summary;
}
async function calculate(records: (assertOpen: () => void) => AsyncGenerator<AuditEntry>, callback: SummarizeAudit<JsonValue, never>, check: () => Promise<void>): Promise<JsonValue> {
  let open = true, failed = false, fault: unknown, passes = 0;
  let active: { close(): Promise<IteratorResult<AuditEntry>> } | undefined;
  function assertOpen() { if (!open) throw error("CONTEXT_CLOSED", "summarize_run"); }
  function fail(cause: unknown): never { failed = true; fault ??= cause; throw cause; }
  const input: AsyncIterable<AuditEntry> = Object.freeze({
    [Symbol.asyncIterator]() {
      assertOpen();
      // Sequential repeat traversals are explicit and bounded; no unbounded tee, reader or iterator retention.
      if (active || ++passes > 16) fail(error("INVALID_DATA", "summary_iteration"));
      const iterator = records(assertOpen);
      let busy = false, closed = false, closing: Promise<IteratorResult<AuditEntry>> | undefined;
      const observe = <R>(promise: Promise<R>): Promise<R> => { void promise.catch(() => {}); return promise; };
      const resource = { close() {
        closing ??= iterator.return(undefined).then(value => { closed = true; if (active === resource) active = undefined; return value; }, fail);
        return observe(closing);
      } };
      active = resource;
      return Object.freeze({
        next() {
          return observe((async () => {
            assertOpen();
            if (busy) fail(error("INVALID_DATA", "summary_iteration"));
            if (closed) return { done: true as const, value: undefined };
            busy = true;
            try {
              const value = await iterator.next();
              assertOpen();
              if (value.done) { closed = true; if (active === resource) active = undefined; }
              return value;
            } catch (cause) { fail(cause); }
            finally { busy = false; }
          })());
        },
        return: () => resource.close(),
        [Symbol.asyncIterator]() { return this; },
      });
    },
  });
  try {
    return await withCleanup(async () => {
      const promise: unknown = Reflect.apply(callback, undefined, [input]);
      if (isProxy(promise) || !isPromise(promise)) throw error("INVALID_DATA", "summarize_run");
      const returned: unknown = await promise;
      open = false;
      const summary = captureSummary(returned as JsonValue);
      if (failed) throw fault;
      await check();
      return summary;
    }, async () => {
      open = false;
      const failures: unknown[] = [];
      try { await active?.close(); } catch (cause) { failures.push(cause); }
      try { await check(); } catch (cause) { failures.push(cause); }
      if (failed && !failures.includes(fault)) failures.push(fault);
      if (failures.length) throw new AggregateError(failures, "Summary reader cleanup failed.");
    });
  } catch (cause) { throw error("IO_FAILED", "summarize_run", cause); }
}
