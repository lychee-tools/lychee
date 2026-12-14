/** Recheck ownership and admission after a saved audit but before acknowledging it to a Service. */
import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import type { AuditCallback } from "@lychee-tools/contract";
import { ConversationExecution } from "../../conversation/execute.ts";
import { conversationFixture, conversationRows, fixtureAgent, modelFixture, requestTool, send, stop, submitDecision, until } from "./fixtures.ts";

test("stop after durable audit but before acknowledgement blocks the file side effect", async t => {
  const saved = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const audit = ConversationExecution.prototype.audit;
  t.mock.method(ConversationExecution.prototype, "audit", async function (this: ConversationExecution, ...args: Parameters<typeof audit>) {
    const event = await Reflect.apply(audit, this, args);
    if (event === "archive.request") { saved.resolve(); await release.promise; }
    return event;
  });
  let sideEffects = 0;
  const archive = { description: "Synthetic archive writer", operations: { save: {
    kind: "write" as const, description: "Save synthetic material", inputSchema: Type.Object({}, { additionalProperties: false }), outputSchema: Type.Boolean(),
  } }, async createClient(append: AuditCallback) {
    return { async save() { await append({ event: "archive.request", payload: { callId: "fixture-write" } }); sideEffects++; return true; } };
  } };
  const model = modelFixture(t), f = await conversationFixture(t, { agent: fixtureAgent(["archive"]), configureServices: () => ({ archive }),
    toolAudit: { recheckAfterAck: { archive: ["archive.request"] } },
  });
  model.reply = () => requestTool("write", "archive_save");
  const { runId } = await send(f.runner, { text: "Synthetic archive write" });
  await until(f.runner, runId, view => view.pendingApprovals?.includes("write") === true);
  await submitDecision(f.runner, runId, { callIds: ["write"], decision: "approve" });
  await saved.promise;
  await stop(f.runner, { runId }); release.resolve();
  await until(f.runner, runId, view => view.status === "idle");
  assert.equal(sideEffects, 0);
  const rows = await conversationRows(f.recordDirectory, runId);
  assert(rows.some(row => row.type === "service.audit" && row.event === "archive.request"));
  const end = rows.at(-1);
  assert(end?.type === "turn.end" && end.status === "stopped");
});
