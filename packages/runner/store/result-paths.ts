/** Published results live in results/jobs/<jobId>.jsonl and results/conversations/<conversationId>.jsonl. */
import { join } from "node:path";
import { error } from "../errors.ts";
import { assertRunId } from "../value.ts";
import { childDirectory } from "./files.ts";

export type ResultKind = "jobs" | "conversations";
/** The managed folder holding one kind of published results; null when it does not exist yet and `create` is false. */
export async function resultFolder(root: string, kind: ResultKind, create = false): Promise<string | null> {
  const results = await childDirectory(root, "results", create);
  return results ? childDirectory(results, kind, create) : null;
}
export async function conversationResultPath(root: string, conversationId: string, create = false): Promise<{ folder: string; name: string; path: string }> {
  assertRunId(conversationId);
  const folder = await resultFolder(root, "conversations", create);
  if (!folder) throw error("INVALID_DATA", "conversation.results");
  return { folder, name: conversationId, path: join(folder, `${conversationId}.jsonl`) };
}
