import { requireRecord } from "../record-view.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type { ChatModel } from "@lychee-tools/contract";

import { capturedFixtureTools, conversationFixture, modelFixture, send, snapshot, stop, until, conversationRows, noArguments, requestTool } from "./fixtures.ts";
import { chatTesting } from "../fixtures/chat.ts";

for (const stopping of [false, true]) test(`Conversation ${stopping ? "stop" : "completion"} waits for owned main-model disposal`, async t => {
  const model = modelFixture(t), gate = Promise.withResolvers<void>(); model.disposalGate = gate.promise;
  const f = await conversationFixture(t), { runId } = await send(f.runner, { text: "synthetic lifecycle" });
  const deadline = Date.now() + 5000;
  while (!model.disposals && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal(model.disposals, 1);
    assert.equal((await snapshot(f.runner, runId)).status, "running");
    if (stopping) await stop(f.runner, { runId });
  } finally { gate.resolve(); }
  await until(f.runner, runId, value => value.status === "idle");
  const rows = await conversationRows(f.recordDirectory, runId);
  assert.equal(requireRecord(rows.at(-1), "turn.end").status, stopping ? "stopped" : "completed");
});
test("main-model disposal failure while parking closes the pending proposal without executing it", async t => {
  const model = modelFixture(t), create = chatTesting.create;
  t.mock.method(chatTesting, "create", async (audit: Parameters<typeof create>[0]) => {
    const client = await create(audit) as ChatModel & AsyncDisposable;
    return { ...client, async [Symbol.asyncDispose]() { await client[Symbol.asyncDispose](); throw new Error("fixture parking cleanup"); } };
  });
  model.reply = () => requestTool("pending-call", "fixture_pendingWrite");
  const f = await conversationFixture(t, { fixtureOperations: [{ name: "pendingWrite", kind: "write", description: "synthetic pending write",
    parameters: noArguments, resultSchema: { type: "number" }, async invoke() { assert.fail("unapproved tool executed"); } }] });
  const { runId } = await send(f.runner, { text: "synthetic pending lifecycle" });
  await until(f.runner, runId, value => value.status === "idle");
  const rows = await conversationRows(f.recordDirectory, runId);
  const terminal = requireRecord(rows.at(-1), "turn.end");
  assert.equal(terminal.status, "failed");
  assert.equal(terminal.errorCode, "RECORDING_FAILED");
  assert.equal(rows.some(row => row.type === "storage.beforeTransaction"), false);
});
test("an async-dispose symbol cannot be registered as a Service operation", () => {
  const service = { description: "Lifecycle only", audits: {}, operations: { [Symbol.asyncDispose]: { kind: "read" as const, description: "Invalid lifecycle operation", inputSchema: noArguments, outputSchema: {} } },
    async clientFactory() { return { async [Symbol.asyncDispose]() { assert.fail("model invoked dispose"); } }; } };
  assert.throws(() => capturedFixtureTools({ lifecycle: service }));
});
