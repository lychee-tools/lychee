/** Run the execution owner in a separate process so it releases its lock through normal exit. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createService, type ChatModel } from "@lychee-tools/contract";
import { createConversationRunner } from "../../index.ts";
import { chatToolsSha256, createChatService } from "./chat.ts";
import { hangGuardMs } from "../hang-guard.ts";

const recordDirectory = process.argv[2];
assert(recordDirectory);
let clients = 0, modelCalls = 0;
const chat = createService({
  description: "Offline Chat fixture for summary rebuild.",
  audits: createChatService().audits,
  async clientFactory(audit): Promise<ChatModel> {
    clients++;
    return {
      async chat(request) {
        const callId = `fixture-${++modelCalls}`;
        await audit({ event: "chat.request", payload: {
          callId, provider: "fixture", model: "offline", timeoutMs: 1_000,
          instructionsSha256: createHash("sha256").update(request.instructions).digest("hex"),
          toolsSha256: chatToolsSha256(request.tools),
        } });
        await audit({ event: "chat.response", payload: { callId, elapsedMs: modelCalls === 1 ? 3 : 7, status: "completed" } });
        return { status: "completed", output: [{ id: `reply-${callId}`, type: "message", role: "assistant", content: [{ type: "output_text", text: "Recorded." }] }] };
      },
    };
  },
  async summarizeAudit(entries) {
    let responses = 0;
    for await (const entry of entries) if (entry.event === "chat.response") responses++;
    return { responses };
  },
});
const runner = createConversationRunner({ recordDirectory, instructions: "Use the offline model.", services: { chat } });
const handle = await runner.createConversation();
await handle.sendMessage({ text: "First sample" });
let turns = 0;
for await (const record of handle.subscribeRecords({ signal: AbortSignal.timeout(hangGuardMs) })) {
  if (record.type !== "turn.end") continue;
  assert.equal(record.status, "completed");
  if (++turns === 2) break;
  await handle.sendMessage({ text: "Second sample" });
}
// Let the owner exit naturally with any pending result IO; the parent verifies publication.
assert.equal(turns, 2);
assert.equal(clients, 2);
assert.equal(modelCalls, 2);
console.log(handle.conversationId);
