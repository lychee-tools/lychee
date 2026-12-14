import type { ConversationRecordOf as RecordOf } from "../record-view.ts";
import { type ConversationToolContext, getSummary, isToolResult, createConversationRunner, send, stop } from "./fixtures.ts";
/** Persistent conversations: one file, follow-up input, explicit model calls and independent snapshot readers. */
import assert from "node:assert/strict";
import test from "node:test";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

import { checkFixtureRecord as checkRunRecord } from "../record-check.ts";
import { answer, conversationFixture, conversationRows, modelFixture, noArguments, requestTool, snapshot, until } from "./fixtures.ts";
import { code } from "../fixtures.ts";
import { fixtureMetrics, publishedTotals } from "./fixture-summary.ts";

const users = ({ native }: ReturnType<typeof modelFixture>["calls"][number]) =>
  native.input.flatMap(item => "role" in item && item.role === "user" ? [item.content] : []);

test("conversation construction and empty listing do no writes or inference", async t => {
  const model = modelFixture(t), f = await conversationFixture(t);
  assert.deepEqual(Object.keys(f.runner).sort(), ["createConversation", "getConversation", "listConversations", "rebuildConversationResults"]);
  assert.equal("then" in f.runner, false); assert.deepEqual(await f.runner.listConversations(), []);
  await assert.rejects(access(f.recordDirectory), { code: "ENOENT" }); assert.equal(model.calls.length, 0);
  await assert.rejects(send(f.runner, { runId: "r00000000", text: "unknown" }), code("NOT_FOUND"));
  await assert.rejects(access(f.recordDirectory), { code: "ENOENT" });
});

test("several inputs retain one run and original model history without projection duplication", async t => {
  const model = modelFixture(t), f = await conversationFixture(t);
  const { runId } = await send(f.runner, { text: "A" });
  let view = await until(f.runner, runId, v => v.status === "idle" && !v.pendingInputs.length && v.messages.length === 2);
  assert.match(runId, /^r[0123456789abcdefghjkmnpqrstvwxyz]{8}$/);
  assert.deepEqual(view.messages.map(m => m.type), ["turn.user", "turn.assistant"]);
  assert.equal((await send(f.runner, { runId, text: "B" })).runId, runId);
  view = await until(f.runner, runId, v => v.status === "idle" && v.messages.length === 4);
  assert.equal(model.calls[1].native.instructions, f.options.instructions);
  assert.deepEqual(model.calls[1].native.input.map(item => "role" in item ? item.role : item.type), ["user", "assistant", "user"]);
  assert.deepEqual(users(model.calls[1]), ["A", "B"]);
  const rows = await conversationRows(f.recordDirectory, runId);
  assert.ok(rows.every(checkRunRecord)); assert.deepEqual(rows.map(r => r.sequence), rows.map((_, i) => i + 1));
  const starts = rows.filter(r => r.type === "turn.start");
  assert.deepEqual(starts.map(r => r.instructions), [f.options.instructions, undefined]);
  assert.deepEqual(starts.map(r => r.turnSequence), rows.filter(r => r.type === "turn.user").map(r => r.sequence));
  const ends = rows.filter(r => r.type === "turn.end" && r.status === "completed");
  assert.deepEqual(ends.map(r => r.turnSequence), starts.map(r => r.turnSequence));
  assert.ok(view.messages.some((m, i) => i && m.sequence > view.messages[i - 1].sequence + 1));
  const summary = await getSummary(f.runner, runId);
  assert(summary);
  assert.deepEqual(await f.runner.listConversations(), [summary]);
  assert.deepEqual([summary.conversationId, summary.runCount, summary.createdAt, summary.updatedAt], [runId, 2, rows[0].at, rows.at(-1)!.at]);
  assert.deepEqual(summary.latestResult, summary.results[1]);
  assert.deepEqual(summary.results.map(r => [r.turnSequence, r.status, fixtureMetrics(r.summary).chat.tokenUsage.requests, fixtureMetrics(r.summary).llm.tokenUsage.requests]),
    ends.map(r => [r.turnSequence, "completed", 1, 0]));
  assert.deepEqual(publishedTotals(summary), {
    tokenUsage: { requests: 2, incompleteRequests: 0, inputTokens: 20, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    webSearchUsage: { searchCalls: 0, incompleteRequests: 0 }, writeStats: { commits: 0 } });
});

test("messages arriving during tools are durable follow-ups, never inserted into the current model context", async t => {
  const model = modelFixture(t), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = await conversationFixture(t, { tools: [{ name: "lookup", description: "Synthetic lookup", parameters: noArguments, resultSchema: { type: "object", properties: { value: { type: "number" } }, required: ["value"], additionalProperties: false },
    async execute() { entered.resolve(); await release.promise; return { status: "completed", result: { value: 5 } }; } }] });
  model.reply = () => model.calls.length === 1 ? requestTool() : answer();
  const { runId } = await send(f.runner, { text: "A" }); await entered.promise;
  await Promise.all([send(f.runner, { runId, text: "B" }), send(f.runner, { runId, text: "C" })]);
  const waiting = await snapshot(f.runner, runId);
  // Concurrent path checks may finish in either order; durable turn.user sequence defines FIFO.
  const received = (await conversationRows(f.recordDirectory, runId)).filter((r): r is RecordOf<"turn.user"> => r.type === "turn.user").slice(1).map(r => r.message);
  assert.deepEqual(received.toSorted(), ["B", "C"]);
  assert.equal(waiting.status, "running"); assert.deepEqual(waiting.pendingInputs.map(m => m.message), received);
  assert.deepEqual(waiting.messages.filter(m => m.type === "turn.user").map(m => m.message), ["A"]);
  release.resolve();
  const view = await until(f.runner, runId, v => v.status === "idle" && !v.pendingInputs.length && v.messages.filter(m => m.type === "turn.assistant").length === 3);
  assert.deepEqual(users(model.calls[1]), ["A"]);
  assert.deepEqual(users(model.calls[2]), ["A", received[0]]);
  assert.deepEqual(users(model.calls[3]), ["A", ...received]);
  assert.equal(view.messages.filter(isToolResult).length, 1);
  const before = await readFile(join(f.recordDirectory, "conversations", `${runId}.jsonl`));
  await snapshot(f.runner, runId); assert.deepEqual(await readFile(join(f.recordDirectory, "conversations", `${runId}.jsonl`)), before);
});

test("read-only service handles audit auxiliary model calls, drain unawaited calls and close retained contexts", async t => {
  const model = modelFixture(t), started = Promise.withResolvers<void>(); let retained!: ConversationToolContext;
  model.auxiliaryStarted = started.resolve;
  const f = await conversationFixture(t, { tools: [{ name: "lookup", description: "Synthetic read-only capability", parameters: noArguments, resultSchema: { type: "number" },
    async execute(_args, context) {
      retained = context; assert.equal("read" in context.clients.ledger, false); assert.equal("applyChanges" in context.clients.storage!, false); assert.equal("commit" in context.clients.storage!, false); assert.equal("run" in context.jobs, false); assert.equal("chat" in context.clients.llm, false);
      assert.deepEqual((await context.clients.storage!.read({})).transactions, []);
      void context.clients.llm.generate({ instructions: "Synthetic", input: "", outputSchema: { type: "object" } });
      await started.promise;
      return { status: "completed", result: 7 };
    } }] });
  model.reply = () => model.calls.length === 1 ? requestTool() : answer();
  const { runId } = await send(f.runner, { text: "read" });
  await until(f.runner, runId, v => v.status === "idle" && v.messages.some(m => m.type === "turn.assistant"));
  assert.equal(model.auxiliary, 1); await assert.rejects(retained.clients.storage!.read({}), code("CONTEXT_CLOSED"));
  await assert.rejects(retained.clients.ledger.sumAmounts({ amounts: [] }), code("CONTEXT_CLOSED"));
  const rows = await conversationRows(f.recordDirectory, runId), response = rows.findIndex(r => r.type === "llm.response" && r.data.operation === "generate");
  assert.ok(response > 0 && response < rows.findIndex(r => r.type === "tool.response"));
  assert.equal(model.calls[1].native.input.filter(item => "role" in item && item.role === "assistant").length, 0, "auxiliary JSON is not an assistant message");
});

test("constructing another handle permits reads but execution ownership rejects conflicts", async t => {
  modelFixture(t); const f = await conversationFixture(t), { runId } = await send(f.runner, { text: "one" });
  await until(f.runner, runId, v => v.status === "idle" && v.messages.length === 2);
  const other = createConversationRunner(f.options); assert.equal((await other.listConversations()).length, 1);
  await assert.rejects(send(other, { runId, text: "conflict" }), code("RUN_BUSY"));
  await assert.rejects(stop(other, { runId }), code("RUN_BUSY"));
});
