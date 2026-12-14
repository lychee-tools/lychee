/** Invocation-local child observations: async iterators are resources, never Promise-valued service calls. */
import { isProxy } from "node:util/types";
import type { ConversationToolContext } from "./types.ts";
import { captureSignal } from "../signal.ts";
import { argument, properties } from "../value.ts";
import type { JobRecord } from "../job/record-schema.ts";

type Subscribe = ConversationToolContext["jobs"]["subscribeRecords"];
export function childRecordScope(source: Subscribe, signal: AbortSignal, admit: () => void): { subscribe: Subscribe; finish(): Promise<void> } {
  let accepting = true;
  const children = new Set<{ close(): Promise<void> }>();
  const subscribe: Subscribe = input => {
    admit();
    if (!accepting) throw new Error("Child record context is closed.");
    argument(!isProxy(input));
    const captured = properties(input, ["runId", "signal"]), callerSignal = captureSignal(captured.signal, "conversation.signal");
    const controller = new AbortController(), combined = AbortSignal.any([signal, callerSignal, controller.signal]);
    const iterable = source({ runId: captured.runId as string, signal: combined });
    const iterator = iterable[Symbol.asyncIterator]();
    let closing: Promise<void> | undefined;
    const child = { close(): Promise<void> {
      if (!closing) {
        controller.abort();
        closing = Promise.resolve(iterator.return?.()).then(() => {}).finally(() => children.delete(child));
      }
      return closing;
    } };
    children.add(child);
    const observed: AsyncIterableIterator<JobRecord> = {
      [Symbol.asyncIterator]() { return this; },
      async next(): Promise<IteratorResult<JobRecord>> {
        if (closing || combined.aborted) { await child.close(); return { done: true, value: undefined }; }
        try {
          admit();
          const value = await iterator.next();
          if (value.done) await child.close();
          return value;
        } catch (cause) { await child.close(); throw cause; }
      },
      async return(): Promise<IteratorResult<JobRecord>> { await child.close(); return { done: true, value: undefined }; },
      async throw(cause: unknown): Promise<IteratorResult<JobRecord>> { await child.close(); throw cause; },
    };
    return observed;
  };
  return { subscribe, async finish() { accepting = false; await Promise.allSettled([...children].map(child => child.close())); } };
}
