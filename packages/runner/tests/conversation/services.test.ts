/** Already admitted nested Service work drains before a stopped turn closes. */
import assert from "node:assert/strict";
import test from "node:test";
import { conversationFixture, conversationRows, modelFixture, requestCode, send, snapshot, stop, until } from "./fixtures.ts";

test("stop waits for an unabortable admitted CodeMode read operation", async t => {
  const model = modelFixture(t), gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  model.auxiliaryGate = gate.promise;
  model.auxiliaryStarted = started.resolve;
  t.after(() => gate.resolve());
  const f = await conversationFixture(t, { configureServices: ({ llm }) => ({ llm }) });
  model.reply = () => requestCode("aux", 'return await llm.generate({ instructions: "Synthetic", input: "x", outputSchema: { type: "object" } });');
  const { runId } = await send(f.runner, { text: "A" }); await started.promise;
  await stop(f.runner, { runId }); assert.equal((await snapshot(f.runner, runId)).status, "stopping");
  gate.resolve(); await until(f.runner, runId, v => v.status === "idle");
  const rows = await conversationRows(f.recordDirectory, runId);
  const generated = rows.findIndex(r => r.type === "llm.response" && r.service === "llm" && r.data.operation === "generate");
  const stopped = rows.findIndex(r => r.type === "turn.end" && r.status === "stopped");
  assert.ok(generated >= 0 && generated < stopped);
});
