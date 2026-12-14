/** Independent file-driven observation. Reader state never shares writer ownership or failure notifications. */
import { isProxy } from "node:util/types";
import { subscribeFileRecords } from "../store/subscription.ts";
import { error, RunnerError } from "../errors.ts";
import { argument, properties } from "../value.ts";
import { captureSignal } from "../signal.ts";
import { ConversationState } from "./state.ts";
import { maxRecordLineBytes } from "../store/files.ts";
import { checkCapturedConversationRecord, type ConversationRecord } from "./contracts.ts";

export function conversationSubscription(conversationId: string, options: { signal: AbortSignal }, count: number,
  locate: () => Promise<string>): AsyncIterableIterator<ConversationRecord> {
  let signal: AbortSignal | undefined, failure: unknown;
  try { argument(count === 1 && !isProxy(options)); signal = captureSignal(properties(options, ["signal"]).signal, "conversation.signal"); }
  catch (cause) { failure = cause; }
  // Parameter failures belong to iteration too. Keep return() directly connected to the shared reader.
  const observedSignal = signal ?? new AbortController().signal, state = new ConversationState(conversationId);
  const contextual = (cause: unknown) => RunnerError.is(cause) && cause.conversationId === conversationId ? cause
    : new RunnerError(RunnerError.is(cause) ? cause.code : "IO_FAILED", "conversation.subscribe", { conversationId, turnSequence: state.active?.turnSequence, cause });
  const iterator = subscribeFileRecords<ConversationRecord>({ signal: observedSignal, maxLineBytes: maxRecordLineBytes, locate: async () => {
    try {
      if (failure) throw failure;
      const path = await locate();
      return { path, validator: {
        observe(record) {
          if (!checkCapturedConversationRecord(record)) throw error("INVALID_DATA", "subscription.record");
          state.observe(record);
        },
        validatePrefix() { state.validateHeader(); },
        isTerminal() { return false; },
      } };
    } catch (cause) {
      throw contextual(cause);
    }
  } });
  // Keep the shared iterator itself: return() must synchronously interrupt a pending next().
  const next = iterator.next.bind(iterator), finish = iterator.return!.bind(iterator);
  iterator.next = (...args) => next(...args).catch(cause => { throw contextual(cause); });
  iterator.return = value => finish(value).catch(cause => { throw contextual(cause); });
  return iterator;
}
