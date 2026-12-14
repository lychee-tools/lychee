/** Synthetic auxiliary work must drain without rewriting an already captured return value. */
import assert from "node:assert/strict";
import test from "node:test";
import { conversationFixture, conversationRows, isToolResult, modelFixture, noArguments, requestTool, send, snapshot, stop, until } from "./fixtures.ts";

test("tool return values are captured before auxiliary drain and stop waits for an unabortable helper", async t => {
  const model = modelFixture(t), gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>(), mutated = Promise.withResolvers<void>();
  model.auxiliaryGate = gate.promise;
  model.auxiliaryStarted = started.resolve;
  t.after(() => gate.resolve());
  const f = await conversationFixture(t, { tools: [{ name: "lookup", description: "Read", parameters: noArguments, resultSchema: { type: "string" },
    async execute(_args, ctx) {
      void ctx.clients.llm.generate({ instructions: "Synthetic", input: "", outputSchema: { type: "object" } });
      await started.promise; // Only the admitted helper may outlive the tool.
      const output = { status: "completed" as const, result: "original" };
      setImmediate(() => { output.result = "changed"; mutated.resolve(); });
      return output;
    } }] });
  model.reply = () => requestTool(); const { runId } = await send(f.runner, { text: "A" }); await mutated.promise;
  await stop(f.runner, { runId }); assert.equal((await snapshot(f.runner, runId)).status, "stopping");
  gate.resolve(); const view = await until(f.runner, runId, v => v.status === "idle");
  const result = view.messages.find(isToolResult)!; assert.equal(result.result, "original");
  const rows = await conversationRows(f.recordDirectory, runId);
  const generated = rows.findIndex(r => r.type === "llm.response" && r.service === "llm" && r.data.operation === "generate");
  const stopped = rows.findIndex(r => r.type === "turn.end" && r.status === "stopped");
  assert.ok(generated >= 0 && generated < stopped);
});
