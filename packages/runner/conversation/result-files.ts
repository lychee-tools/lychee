/** Strict immutable RunResult JSONL. Queries never open source bodies or repair derived files. */
import { constants } from "node:fs";
import { checkRecordFile, hasCode, io, openPrivate, recordFileStat, sameFile, writeBytes } from "../store/files.ts";
import { publishJsonLines } from "../store/publish.ts";
import { conversationResultPath } from "../store/result-paths.ts";
import { capturePublishedFile, type PublishedFile } from "../store/catalog.ts";
import { readResultLines, resultLine } from "../store/result-lines.ts";
import { error, RunnerError, withCleanup } from "../errors.ts";
import { stringifyJson } from "../json.ts";
import { checkConversationInfo, checkConversationRunResult, type ConversationResultInfo } from "./results.ts";
import { resultTimestamp } from "../result-fields.ts";
import type { ConversationRunResult } from "./types.ts";
import type { ConversationSummary } from "./types.ts";

export type ConversationResultLine = ConversationResultInfo | ConversationRunResult;
/** Derived failures have their own diagnostics, never the source recorder's failure/replay path. */
export function resultDiagnostic(conversationId: string, cause: unknown, turnSequence?: number): RunnerError {
  const fault = new RunnerError("IO_FAILED", "conversation.result_append", { conversationId, turnSequence, cause });
  process.emitWarning(JSON.stringify({ conversationId, ...(turnSequence === undefined ? {} : { inputSequence: turnSequence }), diagnostic: fault.diagnostic }),
    { code: "RUNNER_CONVERSATION_RESULT", type: "RunnerWarning" });
  return fault;
}
export function conversationResultHeader(conversationId: string, at: string): ConversationResultInfo {
  const createdAt = resultTimestamp(at);
  return { type: "conversation.info", conversationId, createdAt, updatedAt: createdAt };
}
function valid(ok: unknown): asserts ok { if (!ok) throw error("INVALID_DATA", "conversation.results"); }
function decode(text: string, conversationId: string, previous?: ConversationResultLine): ConversationResultLine {
  const value: unknown = JSON.parse(text);
  if (!previous) valid(checkConversationInfo(value));
  else {
    valid(checkConversationRunResult(value));
    valid(value.turnSequence > (previous.type === "conversation.info" ? 1 : previous.turnSequence));
  }
  valid((value as ConversationResultLine).conversationId === conversationId);
  return value as ConversationResultLine;
}
/** Missing or malformed results require explicit rebuild. Unsafe paths and access errors stay IO_FAILED. */
export async function readConversationResults(root: string, conversationId: string, file?: PublishedFile): Promise<ConversationResultLine[]> {
  try {
    const source = file ?? await capturePublishedFile((await conversationResultPath(root, conversationId)).path, "allow-missing");
    valid(source);
    const rows: ConversationResultLine[] = [];
    await readResultLines(source, text => {
      try { rows.push(decode(text, conversationId, rows.at(-1))); }
      catch (cause) { throw error("INVALID_DATA", "conversation.results", cause); }
    });
    return rows;
  } catch (cause) {
    throw new RunnerError(RunnerError.is(cause) && cause.code === "INVALID_DATA" ? "INVALID_DATA" : "IO_FAILED",
      "conversation.results", { conversationId, cause });
  }
}
export function indexedConversationSummary(rows: readonly ConversationResultLine[]): ConversationSummary {
  const first = rows[0], last = rows.at(-1);
  valid(first?.type === "conversation.info" && last);
  const results = rows.filter(row => row.type === "run.result");
  return { conversationId: first.conversationId, createdAt: first.createdAt,
    updatedAt: last.type === "conversation.info" ? last.updatedAt : last.endedAt,
    runCount: results.length, latestResult: results.at(-1) ?? null, results };
}
export async function replaceConversationResults(root: string, conversationId: string, rows: Iterable<ConversationResultLine>): Promise<void> {
  // Use the strict reader's row/identity/order and cumulative checks before touching the published collection.
  const checked: ConversationResultLine[] = [];
  for (const row of rows) checked.push(decode(stringifyJson(row), conversationId, checked.at(-1)));
  indexedConversationSummary(checked);
  const { folder, name } = await conversationResultPath(root, conversationId, true);
  await publishJsonLines(folder, name, checked);
}
/** Append only newly persisted results. Missing/corrupt history is never implicitly rebuilt. */
export async function appendConversationResults(root: string, conversationId: string, rows: readonly ConversationResultLine[]): Promise<void> {
  if (!rows.length) return;
  if (rows[0].type === "conversation.info") {
    valid(rows.length === 1); decode(stringifyJson(rows[0]), conversationId);
    const { path } = await conversationResultPath(root, conversationId, true);
    try { await io.lstat(path); }
    catch (cause) { if (!hasCode(cause, "ENOENT")) throw cause; await replaceConversationResults(root, conversationId, rows); return; }
    throw error("INVALID_DATA", "conversation.results");
  }
  const previous = await readConversationResults(root, conversationId), next = previous.slice();
  for (const row of rows) next.push(decode(stringifyJson(row), conversationId, next.at(-1)));
  indexedConversationSummary(next);
  const { path } = await conversationResultPath(root, conversationId);
  await checkRecordFile(path);
  const identity = await recordFileStat(path), handle = await openPrivate(path, constants.O_WRONLY | constants.O_APPEND);
  await withCleanup(async () => {
    if (!sameFile(identity, await handle.stat()) || !sameFile(identity, await recordFileStat(path))) throw error("IO_FAILED", "conversation.result_append");
    await writeBytes(handle, Buffer.from(rows.map(resultLine).join("")));
    if (!sameFile(identity, await recordFileStat(path))) throw error("IO_FAILED", "conversation.result_append");
  }, () => io.close(handle));
}
