/** Explicit, execution-free maintenance under the same conversation ownership lock as send/stop. */
import { dirname } from "node:path";
import { conversationFiles, conversationResultFiles, verifyPublishedFile } from "../store/catalog.ts";
import { io, syncDirectory } from "../store/files.ts";
import { acquireNamedLock } from "../store/lock.ts";
import { historyRoot } from "../store/root.ts";
import { argument } from "../value.ts";
import { withCleanup } from "../errors.ts";
import { readConversation } from "./files.ts";
import { replaceConversationResults } from "./result-files.ts";
import type { CapturedAuditServices } from "../service-definitions.ts";

export async function rebuildConversationResults(directory: string, argumentCount: number, services: CapturedAuditServices): Promise<void> {
  argument(argumentCount === 0);
  const root = await historyRoot(directory, false); if (!root) return;
  const lease = await acquireNamedLock(root, "conversations.lock", "conversation.rebuild");
  await withCleanup(async () => {
    const sources = await conversationFiles(root);
    const existing = await conversationResultFiles(root);
    for (const file of sources) {
      existing.delete(file.conversationId);
      const scan = await readConversation(file.path, file.conversationId, { collectResults: true, services });
      await lease.check();
      await replaceConversationResults(root, file.conversationId, scan.results);
    }
    // Successful source reconciliation removes collections whose source no longer exists.
    for (const file of existing.values()) {
      await lease.check();
      await verifyPublishedFile(file);
      await io.unlink(file.path);
      await syncDirectory(dirname(file.path));
    }
  }, () => lease.release());
}
