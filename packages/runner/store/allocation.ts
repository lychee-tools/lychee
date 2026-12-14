/** New-identity allocation. Job and Conversation identities occupy independent namespaces. */
import { RunnerError, error } from "../errors.ts";
import { allocateRunId } from "./ids.ts";
import { conversationFiles, conversationResultFiles } from "./catalog.ts";
import { jobRunIdProbe } from "./job-catalog.ts";

/**
 * The caller holds the namespace's owner lock (`jobs.lock` or `conversations.lock`), which serializes every
 * allocation and first-record publication within that namespace. The candidate is checked by name only;
 * `publish` re-checks that its final name is absent before the atomic rename.
 */
export async function createWithRunId<T>(root: string, publish: (runId: string) => Promise<T>, namespace: "job" | "conversation" = "conversation"): Promise<T> {
  let runId: string;
  try {
    if (namespace === "job") runId = await allocateRunId(await jobRunIdProbe(root));
    else {
      const occupied = new Set([...(await conversationFiles(root)).map(file => file.conversationId), ...(await conversationResultFiles(root)).keys()]);
      runId = await allocateRunId(async candidate => occupied.has(candidate));
    }
  } catch (cause) { throw RunnerError.is(cause) ? cause : error("IO_FAILED", "run-id", cause); }
  return publish(runId);
}
