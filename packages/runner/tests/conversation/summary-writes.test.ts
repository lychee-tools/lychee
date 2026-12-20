import { publishedTotals } from "./fixture-summary.ts";
import { recordsJsonl, conversationRecord } from "../record-view.ts";
import { createConversationRunner, send } from "./fixtures.ts";
/** Write totals use actual Storage result evidence, never tool success or approval. */
import assert from "node:assert/strict";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { conversationTesting } from "../../conversation/runner.ts";
import { conversationFixture, conversationRows, modelFixture, noArguments, until } from "./fixtures.ts";

for (const outcome of ["committed", "unchanged", "not-written", "uncertain", "approval-only"] as const) test(`terminal writeStats uses ${outcome} evidence with duplicate results deduplicated`, async t => {
  modelFixture(t);
  const f = await conversationFixture(t, { fixtureOperations: [{ name: "save", description: "Synthetic", kind: "write", parameters: noArguments,
    resultSchema: { type: "boolean" }, async invoke() { assert.fail("historical tool must never execute"); } }] });
  const { runId } = await send(f.runner, { text: "A" });
  await until(f.runner, runId, v => v.status === "idle");
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const original = await conversationRows(f.recordDirectory, runId);
  const response = original.findIndex(row => row.type === "service.audit" && row.service === "chat" && row.event === "chat.response");
  assert.notEqual(response, -1);
  const rows = original.slice(0, response + 1), at = rows[0].at;
  const push = (value: object) => rows.push(conversationRecord({ conversationId: runId, sequence: rows.length + 1, at, ...value }));
  push({ type: "tool.request", callId: "write", kind: "write", name: "save", arguments: {} });
  push({ type: "tool.decision", callIds: ["write"], decision: "approve" });
  if (outcome !== "approval-only") {
    const result = { type: "storage.afterTransaction", callId: "transaction", data: { filePath: f.ledgerFile, elapsedMs: 1, outcome,
      ...(["not-written", "uncertain"].includes(outcome) ? { error: { code: "UPDATE_FAILED", message: "Synthetic" } } : {}) } };
    push(result); push(result);
  }
  push({ type: "tool.response", callId: "write", status: "completed", result: true });
  push({ type: "turn.end", turnSequence: 2, status: "failed", errorCode: "MODEL_FAILED", errorMessage: "Synthetic terminal failure after tool" });
  const path = join(f.recordDirectory, "conversations", `${runId}.jsonl`);
  await writeFile(path, recordsJsonl(rows));
  const source = await readFile(path), cold = createConversationRunner(f.options);
  await cold.rebuildConversationResults();
  const [summary] = await cold.listConversations(); assert.equal(summary.runCount, 1);
  assert.deepEqual(publishedTotals(summary).writeStats, { commits: outcome === "committed" ? 1 : 0 });
  await cold.rebuildConversationResults(); assert.deepEqual(await cold.listConversations(), [summary]);
  assert.deepEqual(await readFile(path), source);
});
