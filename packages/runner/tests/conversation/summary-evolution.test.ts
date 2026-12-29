import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createConversationReader, rebuildConversationResults } from "../../index.ts";
import { createChatService, type FixtureChatAuditEntry } from "../fixtures/chat.ts";
import { hangGuardMs } from "../hang-guard.ts";

test("Conversation rebuild replaces published statistics per turn without invoking the model", async t => {
  const recordDirectory = await mkdtemp(join(tmpdir(), "runner-conversation-evolution-"));
  t.after(() => rm(recordDirectory, { recursive: true, force: true }));
  const fixturePath = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--import", fixturePath("deny-network.ts"), fixturePath("record-summary-conversation.ts"), recordDirectory,
  ], { timeout: hangGuardMs });
  const conversationId = stdout.trim();
  const reader = createConversationReader({ recordDirectory });
  const handle = await reader.getConversation({ conversationId });
  assert(handle);
  const published = await handle.listRunResults();
  assert.deepEqual(published.map(run => [run.status, run.summary]), [
    ["completed", { chat: { responses: 1 } }], ["completed", { chat: { responses: 1 } }],
  ]);
  const source = join(recordDirectory, "conversations", `${conversationId}.jsonl`);
  const result = join(recordDirectory, "results", "conversations", `${conversationId}.jsonl`);
  const raw = await readFile(source), oldResult = await readFile(result);

  let factoryReads = 0;
  const chat = {
    audits: createChatService().audits,
    get clientFactory(): never { factoryReads++; throw new Error("Rebuild must not access the model client factory."); },
    async summarizeAudit(entries: AsyncIterable<FixtureChatAuditEntry>) {
      let responses = 0, elapsedMs = 0;
      for await (const entry of entries) if (entry.event === "chat.response") {
        responses++;
        elapsedMs += entry.payload.elapsedMs;
      }
      return { responses, elapsedMs };
    },
  };
  const { audits, summarizeAudit } = chat;
  await assert.rejects(rebuildConversationResults({ recordDirectory, services: { chat: {
    audits,
    async summarizeAudit(entries: AsyncIterable<FixtureChatAuditEntry>) {
      const stats = await summarizeAudit(entries);
      if (stats.elapsedMs === 7) throw new Error("Fixture reducer failed on the second turn.");
      return stats;
    },
  } } }), { code: "INVALID_DATA", phase: "conversation.summary_usage", conversationId, turnSequence: published[1].turnSequence });
  assert.deepEqual(await readFile(source), raw);
  assert.deepEqual(await readFile(result), oldResult);
  assert.deepEqual(await handle.listRunResults(), published);

  const input = { recordDirectory, services: { chat } };
  await rebuildConversationResults(input);
  const expected = published.map((run, index) => ({ ...run, summary: { chat: { responses: 1, elapsedMs: index === 0 ? 3 : 7 } } }));
  assert.deepEqual(await handle.listRunResults(), expected);
  const rebuilt = await readFile(result);
  assert.notDeepEqual(rebuilt, oldResult);
  assert.deepEqual(await readFile(source), raw);
  await rebuildConversationResults(input);
  assert.deepEqual(await handle.listRunResults(), expected);
  assert.deepEqual(await readFile(result), rebuilt);
  assert.deepEqual(await readFile(source), raw);
  assert.equal(factoryReads, 0);
});
