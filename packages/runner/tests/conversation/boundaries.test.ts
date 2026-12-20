import { requireRecord } from "../record-view.ts";
import { isToolResult, send, stop, subscribe } from "./fixtures.ts";
/** Capture, admission, cancellation and independent subscriber boundaries for conversation handles. */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { access } from "node:fs/promises";
import test from "node:test";

import { createConversationRunner } from "../../index.ts";
import type { FixtureRecord as RunRecord } from "../record-check.ts";
import { code } from "../fixtures.ts";
import { injectedOptions, answer, conversationFixture, conversationRows, modelFixture, noArguments, requestCode, submitDecision, snapshot, until } from "./fixtures.ts";

for (const name of ["removed-tools", "removed-tool-audit", "removed-chat-service", "missing-chat", "invalid-chat", "unknown-key", "removed-budget"] as const) test(`conversation configuration rejects ${name} synchronously`, () => {
  const base = injectedOptions({ recordDirectory: "/private/fixture", instructions: "Synthetic" });
  const value = name === "removed-tools" ? { ...base, tools: [] }
    : name === "removed-tool-audit" ? { ...base, ["tool" + "Audit"]: {} }
    : name === "removed-chat-service" ? { ...base, ["chat" + "Service"]: base.services.chat }
    : name === "missing-chat" ? { ...base, services: { llm: base.services.llm } }
    : name === "invalid-chat" ? { ...base, services: { ...base.services, chat: { description: "Missing factory" } } }
    : name === "unknown-key" ? { ...base, llm: {} } : { ...base, budgets: { maxModelCalls: 8 } };
  assert.throws(() => createConversationRunner(value as never), code("INVALID_ARGUMENT"));
});

test("factory and operation capture reject getters/proxies without IO or callback execution", async t => {
  const f = await conversationFixture(t), model = modelFixture(t); let invoked = 0;
  const trap = () => { invoked++; throw new Error("must not call"); };
  assert.throws(() => createConversationRunner(new Proxy(injectedOptions(f.options), { ownKeys: trap })), code("INVALID_ARGUMENT"));
  await assert.rejects(send(f.runner, Object.defineProperty({}, "text", { enumerable: true, get: trap }) as never), code("INVALID_ARGUMENT"));
  await assert.rejects(send(f.runner, { text: "\ud800" }), code("INVALID_ARGUMENT"));
  await assert.rejects(send(f.runner, { text: " " }), code("INVALID_ARGUMENT"));
  await assert.rejects(Reflect.apply(f.runner.listConversations, f.runner, [{}]), code("INVALID_ARGUMENT"));
  await assert.rejects(stop(f.runner, { runId: "../x" }), code("INVALID_ARGUMENT"));
  assert.equal(invoked, 0); assert.equal(model.calls.length, 0); await assert.rejects(access(f.recordDirectory), { code: "ENOENT" });
  const handle = await f.runner.createConversation();
  const iterator = handle.subscribeRecords({ signal: { aborted: false } as AbortSignal })[Symbol.asyncIterator]();
  await assert.rejects(iterator.next(), code("INVALID_ARGUMENT"));
});

test("stop cancels an admitted chat, keeps later follow-ups and does not poison future signals", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), entered = Promise.withResolvers<void>();
  model.reply = request => {
    if (model.calls.length > 1) return answer("follow up");
    entered.resolve(); return new Promise(resolve => request.abortSignal!.addEventListener("abort", () => resolve({ status: "cancelled" }), { once: true }));
  };
  const { runId } = await send(f.runner, { text: "A" }); await entered.promise;
  await send(f.runner, { runId, text: "B" }); await Promise.all([stop(f.runner, { runId }), stop(f.runner, { runId })]);
  const view = await until(f.runner, runId, v => v.status === "idle" && !v.pendingInputs.length && v.messages.some(m => m.type === "turn.assistant"));
  assert.equal(view.messages.filter(m => (m.type === "turn.end" && m.status === "stopped")).length, 1);
  assert.equal(model.calls[0].abortSignal!.aborted, true); assert.equal(model.calls[1].abortSignal!.aborted, false);
  assert.deepEqual(model.calls[1].native.input.filter(item => "role" in item && item.role === "user"), [{ role: "user", content: "B" }]);
  const rows = await conversationRows(f.recordDirectory, runId), users = rows.filter(row => row.type === "turn.user");
  assert.deepEqual(users.map(row => row.message), ["A", "B"]);
  assert.deepEqual(rows.filter(row => row.type === "turn.end").map(row => [row.turnSequence, row.status]),
    [[users[0].sequence, "stopped"], [users[1].sequence, "completed"]]);
});

test("stop waits for an unabortable admitted tool result and closes the rest of the batch honestly", async t => {
  const model = modelFixture(t), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(); let tools = 0;
  const f = await conversationFixture(t, { fixtureOperations: [{ name: "save", kind: "write", description: "Synthetic write", parameters: noArguments, resultSchema: { type: "number" },
    async invoke() { tools++; entered.resolve(); await release.promise; return 5; } }] });
  model.reply = () => ({ status: "completed", output: [{ type: "tool.request", callId: "a", data: { name: "fixture_save", arguments: {} } }, { type: "tool.request", callId: "b", data: { name: "fixture_save", arguments: {} } }] });
  const { runId } = await send(f.runner, { text: "A" });
  await until(f.runner, runId, v => !!v.pendingApprovals?.length);
  await submitDecision(f.runner, runId, { callIds: ["a", "b"], decision: "approve" });
  await entered.promise; await stop(f.runner, { runId });
  assert.equal((await snapshot(f.runner, runId)).status, "stopping"); release.resolve();
  const view = await until(f.runner, runId, v => v.status === "idle");
  assert.equal(tools, 1); assert.equal(model.calls.length, 1);
  const results = view.messages.filter(isToolResult);
  assert.deepEqual(results.map(m => [m.callId, m.status]), [["a", "completed"], ["b", "skipped"]]);
  assert.deepEqual(results[0].result, 5);
  assert.deepEqual(results[1].result, { code: "STOPPED", message: "This turn did not produce a confirmed tool result." });
  const end = view.messages.at(-1); assert(end?.type === "turn.end" && end.status === "stopped");
  const rows = await conversationRows(f.recordDirectory, runId);
  assert.deepEqual(rows.filter(row => row.type === "tool.start").map(row => row.callId), ["a"]);
});

test("iteration break, pending return and abort independently release subscribers without stopping execution", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), release = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  model.reply = async () => { entered.resolve(); await release.promise; return answer(); };
  const { runId } = await send(f.runner, { text: "A" }); await entered.promise;
  const a = new AbortController(), b = new AbortController();
  const one = subscribe(f.runner, { runId, signal: a.signal })[Symbol.asyncIterator]();
  const two = subscribe(f.runner, { runId, signal: b.signal })[Symbol.asyncIterator]();
  const first = await one.next(); await two.next(); assert.ok(!first.done);
  const waiting = one.next(); await one.return!(); assert.equal((await waiting).done, true);
  assert.equal(getEventListeners(a.signal, "abort").length, 0);
  const next = two.next(); b.abort(); assert.equal((await next).done, true); assert.equal(getEventListeners(b.signal, "abort").length, 0);
  assert.equal(model.calls[0].abortSignal!.aborted, false);
  release.resolve(); const view = await until(f.runner, runId, v => v.status === "idle");
  assert.equal(view.messages.at(-1)!.type, "turn.assistant");
});

test("slow subscribers replay every saved record and previously delivered records remain independent", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), release = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  model.reply = async () => { if (model.calls.length === 1) { entered.resolve(); await release.promise; } return answer(); };
  const { runId } = await send(f.runner, { text: "A" }); await entered.promise;
  const controller = new AbortController(), iterator = subscribe(f.runner, { runId, signal: controller.signal })[Symbol.asyncIterator]();
  const first = await iterator.next(); assert.ok(!first.done); const original = structuredClone(first.value);
  await send(f.runner, { runId, text: "B" }); await send(f.runner, { runId, text: "C" });
  assert.equal(first.value.type, "conversation.info");
  const seen: number[] = [first.value.sequence];
  let last: RunRecord | undefined;
  while (last?.type !== "turn.user" || last.message !== "C") {
    const next = await iterator.next(); assert.ok(!next.done); last = next.value; seen.push(last.sequence);
  }
  assert.deepEqual(seen, seen.map((_, i) => i + 1)); assert.deepEqual(first.value, original);
  last.message = "mutated"; assert.equal((await snapshot(f.runner, runId)).pendingInputs.at(-1)!.message, "C");
  await iterator.return!(); release.resolve(); await until(f.runner, runId, v => v.status === "idle" && !v.pendingInputs.length && v.messages.length === 6);
});

test("pre-aborted subscription does not read, while missing conversation and malformed signal reject on iteration", async t => {
  const f = await conversationFixture(t), controller = new AbortController(); controller.abort();
  const iterator = subscribe(f.runner, { runId: "r00000000", signal: controller.signal })[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).done, true); await assert.rejects(access(f.recordDirectory), { code: "ENOENT" });
  await assert.rejects(subscribe(f.runner, { runId: "r00000000", signal: new AbortController().signal })[Symbol.asyncIterator]().next(), code("NOT_FOUND"));
});

test("model, auxiliary calls and tool iterations continue past the former Runner call caps", async t => {
  const model = modelFixture(t);
  const f = await conversationFixture(t, { configureServices: ({ llm, storage }) => ({ llm, storage: storage! }) });
  model.reply = () => model.calls.length <= 18 ? requestCode(`tool-${model.calls.length}`, `
    await llm.generate({ instructions: "Synthetic", input: "fixture", outputSchema: { type: "object" } });
    await llm.search({ query: "Synthetic", outputSchema: { type: "object" } });
    return true;`) : answer();
  const { runId } = await send(f.runner, { text: "A" });
  // The 55 audited model calls are a stress workload, not the ordinary single-turn wait budget.
  const view = await until(f.runner, runId, v => v.status === "idle" && v.messages.at(-1)?.type === "turn.assistant");
  assert.equal(model.calls.length, 19); assert.equal(model.auxiliary, 36);
  assert.equal(view.messages.filter(isToolResult).length, 18);
  assert.equal(view.messages.some(m => (m.type === "turn.end" && m.status === "failed")), false);
  const end = (await conversationRows(f.recordDirectory, runId)).at(-1);
  assert(end?.type === "turn.end" && end.status === "completed");
  const summary = (await f.runner.listConversations())[0];
  assert.equal(summary.runCount, 1);
  const usage = (requests: number, searchCalls: number) => ({
    tokenUsage: { requests, incompleteRequests: 0, inputTokens: 10 * requests, outputTokens: 2 * requests,
      cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    webSearchUsage: { searchCalls, incompleteRequests: 0 },
  });
  assert.deepEqual(summary.results[0].summary, { chat: usage(19, 0), llm: usage(36, 18), storage: { writeStats: { commits: 0 } } });
});

test("Runner has no processing deadline; explicit stop still cancels an active call", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const model = modelFixture(t), f = await conversationFixture(t), entered = Promise.withResolvers<void>();
  model.reply = request => {
    entered.resolve();
    return new Promise(resolve => request.abortSignal!.addEventListener("abort", () => resolve({ status: "cancelled" }), { once: true }));
  };
  const { runId } = await send(f.runner, { text: "A" }); await entered.promise;
  t.mock.timers.tick(600_001); await new Promise(resolve => setImmediate(resolve));
  assert.equal(model.calls[0].abortSignal!.aborted, false);
  assert.equal((await snapshot(f.runner, runId)).status, "running");
  await stop(f.runner, { runId }); t.mock.timers.reset();
  const view = await until(f.runner, runId, v => v.status === "idle");
  const end = view.messages.at(-1); assert(end?.type === "turn.end" && end.status === "stopped");
  assert.equal(view.messages.some(m => (m.type === "turn.end" && m.status === "failed")), false);
});

test("large inputs and more than 32 pending follow-ups remain durable and execute FIFO", async t => {
  const model = modelFixture(t), f = await conversationFixture(t);
  const release = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  model.reply = async () => { if (model.calls.length === 1) { entered.resolve(); await release.promise; } return answer(); };
  const large = "中文".repeat(20_000), queued = [large + " follow-up", ...Array.from({ length: 33 }, (_, i) => `Follow-up ${i}`)];
  assert.ok(Buffer.byteLength(large) > 64_000);
  const { runId } = await send(f.runner, { text: large }); await entered.promise;
  for (const text of queued) await send(f.runner, { runId, text });
  const waiting = await snapshot(f.runner, runId);
  assert.deepEqual(waiting.pendingInputs.map(m => m.message), queued);
  assert.equal(model.calls.length, 1);
  release.resolve();
  // This stress case persists 35 full model histories; keep its IO budget independent of ordinary single-run waits.
  const view = await until(f.runner, runId, v => v.status === "idle" && !v.pendingInputs.length && v.messages.length === (queued.length + 1) * 2);
  assert.deepEqual(view.messages.filter(m => m.type === "turn.user").map(m => m.message), [large, ...queued]);
  assert.equal(model.calls.length, queued.length + 1);
});

test("tool arguments and results above the former per-tool caps are preserved", async t => {
  const model = modelFixture(t), argument = "x".repeat(64_001), result = "y".repeat(1_000_001);
  const f = await conversationFixture(t, { fixtureOperations: [{ name: "save", kind: "write", description: "Synthetic write", parameters: {
    type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false,
  }, resultSchema: { type: "string" }, invoke(args) {
    assert.equal(args.text, argument); return result;
  } }] });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [{ type: "tool.request", callId: "large-tool", data: { name: "fixture_save", arguments: { text: argument } } }] } : answer();
  const { runId } = await send(f.runner, { text: "A" });
  await until(f.runner, runId, v => !!v.pendingApprovals?.length);
  await submitDecision(f.runner, runId, { callIds: ["large-tool"], decision: "approve" });
  const view = await until(f.runner, runId, v => v.status === "idle" && v.messages.at(-1)?.type === "turn.assistant");
  assert.equal(requireRecord(view.messages.find(isToolResult), "tool.response").result, result);
  const output = model.calls[1].native.input.find(item => item.type === "function_call_output");
  assert(output?.type === "function_call_output" && typeof output.output === "string");
  assert.equal(output.call_id, "large-tool");
  assert.deepEqual(JSON.parse(output.output), { status: "completed", result, review: { decision: "approve" } });
});
