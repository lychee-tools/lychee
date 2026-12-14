/** Metadata-only enumeration of the supported Job and Conversation namespaces. */
import { dirname, join, resolve } from "node:path";
import type { Stats } from "node:fs";
import { childDirectory, checkRecordFile, hasCode, io, privateStat, recordFileStat, sameFile } from "./files.ts";
import { historyRoot } from "./root.ts";
import { error, RunnerError } from "../errors.ts";
import { idPattern, jobPattern } from "../value.ts";
import { resultFolder } from "./result-paths.ts";

export type PublishedFile = { path: string; identity: Stats; parentIdentity: Stats };
export function capturePublishedFile(path: string): Promise<PublishedFile>;
export function capturePublishedFile(path: string, missing: "allow-missing"): Promise<PublishedFile | null>;
export async function capturePublishedFile(path: string, missing?: "allow-missing"): Promise<PublishedFile | null> {
  let identity: Stats;
  try { identity = await recordFileStat(path); }
  catch (cause) {
    if (missing === "allow-missing" && RunnerError.is(cause) && hasCode(cause.cause, "ENOENT")) return null;
    throw cause;
  }
  // Once the file has been observed, lost parent identity is an I/O fault, not cold absence.
  try {
    const parentIdentity = await io.lstat(dirname(path));
    privateStat(parentIdentity, true);
    return { path, identity, parentIdentity };
  } catch (cause) { throw RunnerError.is(cause) ? cause : error("IO_FAILED", "identity", cause); }
}
export type RunFile = PublishedFile & { runId: string; jobId: string };
/** Recheck cold-discovered identity without touching payload bytes. */
export async function verifyPublishedFile(file: PublishedFile, minimumSize = 0): Promise<void> {
  try {
    const parent = await io.lstat(dirname(file.path)); privateStat(parent, true);
    if (!sameFile(parent, file.parentIdentity) || await io.realpath(file.path) !== resolve(file.path)) throw error("IO_FAILED", "identity");
    const named = await recordFileStat(file.path);
    if (!sameFile(named, file.identity) || named.size < minimumSize) throw error("IO_FAILED", "identity");
  } catch (cause) { throw RunnerError.is(cause) ? cause : error("IO_FAILED", "identity", cause); }
}
/** Job names from the jobs/ directory itself, including Jobs that have no run file yet. */
export async function jobDirectoryNames(root: string): Promise<Set<string>> {
  const names = new Set<string>();
  try {
    const jobs = await childDirectory(root, "jobs");
    if (!jobs) return names;
    for (const name of await io.readdir(jobs)) {
      if (name.startsWith(".")) continue;
      if (!jobPattern.test(name) || name.length > 128) throw error("INVALID_DATA", "directory");
      if (await childDirectory(jobs, name)) names.add(name);
    }
    return names;
  } catch (cause) { throw cause instanceof RunnerError ? cause : error("IO_FAILED", "query", cause); }
}
export async function runFiles(directory: string, name?: string): Promise<RunFile[]> {
  try {
    const root = await historyRoot(directory, false);
    if (!root) return [];
    const jobs = await childDirectory(root, "jobs");
    if (!jobs) return [];
    const names = name === undefined ? await io.readdir(jobs) : [name];
    const result: RunFile[] = [];
    for (const job of names) {
      if (job.startsWith(".")) continue;
      if (!jobPattern.test(job) || job.length > 128) throw error("INVALID_DATA", "directory");
      const folder = await childDirectory(jobs, job);
      if (!folder) continue;
      for (const file of await io.readdir(folder)) {
        if (!file.endsWith(".jsonl") || file.startsWith(".")) continue;
        const runId = file.slice(0, -6);
        if (!idPattern.test(runId)) throw error("INVALID_DATA", "directory");
        const path = join(folder, file);
        result.push({ runId, jobId: job, ...await capturePublishedFile(path) });
      }
    }
    const ids = new Set(result.map(file => file.runId));
    if (ids.size !== result.length) throw error("INVALID_DATA", "directory");
    return result;
  } catch (cause) { throw cause instanceof RunnerError ? cause : error("IO_FAILED", "query", cause); }
}
/** Basenames provide zero-result owners; contents are intentionally ignored during rebuild discovery. */
export async function jobResultFiles(root: string): Promise<Map<string, PublishedFile>> {
  const result = new Map<string, PublishedFile>();
  const folder = await resultFolder(root, "jobs");
  if (!folder) return result;
  for (const file of await io.readdir(folder)) {
    if (file.startsWith(".") || !file.endsWith(".jsonl")) continue;
    const jobId = file.slice(0, -6);
    if (!jobPattern.test(jobId) || jobId.length > 128) throw error("INVALID_DATA", "results");
    const path = join(folder, file);
    result.set(jobId, await capturePublishedFile(path));
  }
  return result;
}
/** Published Conversation identities, also reserved for allocation without reading payloads. */
export async function conversationResultFiles(root: string): Promise<Map<string, PublishedFile>> {
  const files = new Map<string, PublishedFile>(), folder = await resultFolder(root, "conversations");
  if (!folder) return files;
  for (const name of await io.readdir(folder)) {
    if (name.startsWith(".") || !name.endsWith(".jsonl")) continue;
    const conversationId = name.slice(0, -6);
    if (!idPattern.test(conversationId)) throw error("INVALID_DATA", "conversation.directory");
    files.set(conversationId, await capturePublishedFile(join(folder, name)));
  }
  return files;
}
/** Safe directory/name discovery only. Each candidate still needs strict file checks
 * before use; recovery keeps those checks inside its per-Conversation fault boundary.
 */
export async function conversationCandidates(root: string): Promise<{ conversationId: string; path: string }[]> {
  const directory = await childDirectory(root, "conversations");
  if (!directory) return [];
  const files: { conversationId: string; path: string }[] = [];
  for (const name of await io.readdir(directory)) {
    if (name.startsWith(".") || !name.endsWith(".jsonl")) continue;
    const conversationId = name.slice(0, -6);
    if (!idPattern.test(conversationId)) throw error("INVALID_DATA", "conversation.directory");
    files.push({ conversationId, path: join(directory, name) });
  }
  return files.sort((a, b) => a.conversationId.localeCompare(b.conversationId));
}
/** Strict metadata discovery for queries, allocation and explicit rebuild. */
export async function conversationFiles(root: string): Promise<{ conversationId: string; path: string }[]> {
  const files = await conversationCandidates(root);
  for (const file of files) await checkRecordFile(file.path);
  return files;
}
