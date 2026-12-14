/** File-only Conversation access; no factories, writer lease, or derived reducers. */
import { join } from "node:path";
import { isProxy } from "node:util/types";
import { conversationResultFiles } from "../store/catalog.ts";
import { historyRoot } from "../store/root.ts";
import { checkRecordFile, childDirectory, hasCode } from "../store/files.ts";
import { RunnerError } from "../errors.ts";
import { argument, directoryArgument, properties, assertRunId } from "../value.ts";
import { indexedConversationSummary, readConversationResults } from "./result-files.ts";
import { conversationSubscription } from "./subscription.ts";
import type { ConversationReader, ConversationReaderHandle, ConversationSummary } from "./types.ts";

export function operation<T>(promise: Promise<T>, phase: string, conversationId?: string): Promise<T> {
  return promise.catch(cause => {
    if (RunnerError.is(cause) && (!conversationId || cause.conversationId === conversationId)) throw cause;
    throw new RunnerError(RunnerError.is(cause) ? cause.code : "IO_FAILED", phase, { conversationId, cause });
  });
}

export class ConversationFiles {
  private readonly directory: string;
  constructor(directory: string) { this.directory = directory; }
  async filePath(conversationId: string): Promise<string> {
    const root = await historyRoot(this.directory, false);
    if (!root) throw new RunnerError("NOT_FOUND", "conversation.lookup", { conversationId });
    const directory = await childDirectory(root, "conversations");
    if (!directory) throw new RunnerError("NOT_FOUND", "conversation.lookup", { conversationId });
    const path = join(directory, `${conversationId}.jsonl`);
    try { await checkRecordFile(path); }
    catch (cause) {
      if (hasCode(cause, "ENOENT") || RunnerError.is(cause) && hasCode(cause.cause, "ENOENT")) throw new RunnerError("NOT_FOUND", "conversation.lookup", { conversationId });
      throw cause;
    }
    return path;
  }
  async summary(conversationId: string, count: number): Promise<ConversationSummary> {
    argument(count === 0);
    const root = await historyRoot(this.directory, false);
    if (!root) throw new RunnerError("INVALID_DATA", "conversation.results", { conversationId });
    return indexedConversationSummary(await readConversationResults(root, conversationId));
  }

  async list(count: number): Promise<ConversationSummary[]> {
    argument(count === 0);
    const root = await historyRoot(this.directory, false); if (!root) return [];
    const listed = [];
    for (const [conversationId, file] of await conversationResultFiles(root)) {
      listed.push(await operation(readConversationResults(root, conversationId, file).then(indexedConversationSummary), "conversation.list", conversationId));
    }
    return listed.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
      || (a.conversationId < b.conversationId ? 1 : a.conversationId > b.conversationId ? -1 : 0));
  }

  async locate(identity: { conversationId: string }, count: number): Promise<string | null> {
    argument(count === 1 && !isProxy(identity));
    const { conversationId } = properties(identity, ["conversationId"]); assertRunId(conversationId);
    try { await this.filePath(conversationId); }
    catch (cause) { if (RunnerError.is(cause) && cause.code === "NOT_FOUND") return null; throw cause; }
    return conversationId;
  }
  handle(conversationId: string): ConversationReaderHandle {
    const summary = (count: number) => operation(this.summary(conversationId, count), "conversation.summary", conversationId);
    const subscribe = (options: { signal: AbortSignal }, count: number) =>
      conversationSubscription(conversationId, options, count, () => this.filePath(conversationId));
    return Object.freeze({ conversationId,
      getSummary() { return summary(arguments.length); },
      listRunResults() { return summary(arguments.length).then(value => value.results); },
      subscribeRecords(options) { return subscribe(options, arguments.length); },
    } satisfies ConversationReaderHandle);
  }
}
export function createConversationReader(input: { recordDirectory: string }): ConversationReader {
  argument(arguments.length === 1);
  const fields = properties(input, ["recordDirectory"]); directoryArgument(fields.recordDirectory);
  const files = new ConversationFiles(fields.recordDirectory);
  return Object.freeze({
    getConversation(identity) {
      return operation(files.locate(identity, arguments.length).then(conversationId => conversationId === null ? null : files.handle(conversationId)), "conversation.get");
    },
    listConversations() { return operation(files.list(arguments.length), "conversation.list"); },
  } satisfies ConversationReader);
}
