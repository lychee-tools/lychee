import { operation } from "./operation-fixtures.ts";
import { event, number as numberSchema, payload as auditPayload } from "../fixtures/audit-events.ts";
import { createChatService } from "../fixtures/chat.ts";
import assert from "node:assert/strict";
import { realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { hangGuardMs, testGuardMs } from "../hang-guard.ts";
import { createConversationReader, createConversationRunner, rebuildConversationResults } from "../../index.ts";
import { ConversationExecution } from "../../conversation/execute.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import type { ServiceDefinitions } from "../../index.ts";
import { answer, conversationFixture, conversationRows, injectedOptions, modelFixture, noArguments, requestRead, stage2Services } from "./fixtures.ts";

async function terminal(handle: { subscribeRecords(input: { signal: AbortSignal }): AsyncIterable<{ type: string }> },
  signal = AbortSignal.timeout(hangGuardMs), missing = "Missing durable terminal") {
  for await (const row of handle.subscribeRecords({ signal })) {
    if (row.type === "turn.end") return row;
  }
  assert.fail(missing);
}

test("Conversation captures independent definitions; client receiver, disposal and dynamic summary sources", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), observed: string[] = [];
  const sharedClient = { async inspect() { assert.equal(this, sharedClient); return 7; }, async [Symbol.asyncDispose]() { observed.push("dispose"); } };
  const first = { description: "Synthetic scoped test service.", audits: { "fixture.seen": event("Observed the first client binding.", auditPayload({ count: numberSchema }, ["count"])) }, operations: { inspect: operation("read", "Inspect", noArguments, { type: "number" }) }, async clientFactory(this: void, audit: Parameters<NonNullable<ServiceDefinitions[string]>["clientFactory"]>[0]) {
    assert.equal(this, undefined); observed.push("first");
    await audit({ event: "fixture.seen", payload: { count: 7 } }); return sharedClient;
  } };
  let summaries = 0;
  const reduce = { audits: {}, async summarizeAudit(entries: AsyncIterable<unknown>) {
    summaries++;
    assert.deepEqual(await Array.fromAsync(entries), []);
    assert.deepEqual(await Array.fromAsync(entries), []);
    return null;
  } };
  const services = { chat: createChatService(), first, "counter \u{1F9EE}": { description: "Synthetic scoped test service.",
    async clientFactory() { observed.push("second"); return { async [Symbol.asyncDispose]() { observed.push("dispose second"); } }; }, ...reduce,
  }, number: { description: "Synthetic scoped test service.", audits: {}, async clientFactory() { return {}; }, async summarizeAudit() { return 7; } } } satisfies ServiceDefinitions;
  const runner = createConversationRunner({ ...injectedOptions(f.options), services });
  first.clientFactory = async () => assert.fail("Late factory replacement must not be used");
  const handle = await runner.createConversation();
  assert.deepEqual(observed, []);
  model.reply = () => model.calls.length === 1 ? requestRead("inspect", "first.inspect") : answer();
  await handle.sendMessage({ text: "Synthetic" });
  await terminal(handle);
  const rows = await conversationRows(f.recordDirectory, handle.conversationId);
  const result = rows.find(row => row.type === "tool.response");
  assert(result?.status === "completed");
  assert.deepEqual(result.result, { value: 7, output: [] });
  const root = await realpath(f.recordDirectory);
  await conversationTesting.flush(root, handle.conversationId);
  await conversationTesting.releaseOwner(root);
  const reader = createConversationReader({ recordDirectory: root });
  const readOnly = (await reader.getConversation({ conversationId: handle.conversationId }))!;
  assert.equal(Object.hasOwn(readOnly, "sendMessage"), false);
  assert.equal((await terminal(readOnly)).type, "turn.end");
  const before = await readOnly.listRunResults();
  assert.equal(summaries, 1, "reading and subscribing do not rerun summarizers");
  const stats = { chat: stage2Services.chat, first: { audits: first.audits }, "counter \u{1F9EE}": reduce, number: services.number };
  Object.defineProperty(stats.number, "clientFactory", { get() { assert.fail("rebuild inspected the factory"); } });
  const { chat, number } = stats;
  const incomplete = { chat, number, "counter \u{1F9EE}": reduce };
  await assert.rejects(rebuildConversationResults({ recordDirectory: root, services: incomplete }), { code: "INVALID_DATA" });
  assert.deepEqual(await readOnly.listRunResults(), before);
  await rebuildConversationResults({ recordDirectory: root, services: stats });
  const results = await readOnly.listRunResults();
  assert.deepEqual(results, (await readOnly.getSummary()).results);
  assert.deepEqual(results, before);
  assert.deepEqual(Object.keys(results[0].summary).sort(), ["chat", "counter \u{1F9EE}", "number"]);
  assert.equal(results[0].summary["counter \u{1F9EE}"], null);
  assert.equal(results[0].summary.number, 7);
  assert.equal(summaries, 2);
  assert.deepEqual(observed, ["first", "second", "dispose", "dispose second"]);
});

test("Conversation tool scopes skip missing disposal and accept a non-enumerable symbol", async t => {
  const model = modelFixture(t), f = await conversationFixture(t);
  let disposed = 0;
  const nonenumerable = Object.defineProperty({}, Symbol.asyncDispose, { value: async function(this: object) {
    assert.equal(this, nonenumerable); disposed++;
  } });
  const runner = createConversationRunner({ ...injectedOptions(f.options), services: {
    chat: createChatService(),
    missing: { description: "Resource-free.", audits: {}, operations: { read: operation("read", "Read", noArguments, { type: "number" }) }, async clientFactory() { return { async read() { return 1; } }; } },
    nonenumerable: { description: "Non-enumerable disposer.", audits: {}, async clientFactory() { return nonenumerable; } },
  } });
  model.reply = () => model.calls.length === 1 ? requestRead("probe", "missing.read") : answer();
  const handle = await runner.createConversation();
  await handle.sendMessage({ text: "probe scope" }); await terminal(handle);
  assert.equal(disposed, 1);
});

for (const target of ["conversation file", "writer lock"] as const)
  test(`a paused tool factory cannot lead to a client call after replacing the ${target}`, { timeout: testGuardMs }, async t => {
    const model = modelFixture(t), f = await conversationFixture(t);
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
    let starts = 0;
    t.after(() => resume.resolve());
    const runner = createConversationRunner({ ...injectedOptions(f.options), services: {
      chat: createChatService(),
      synthetic: { description: "Synthetic scoped test service.", audits: {}, operations: { query: operation("read", "Query", noArguments, { type: "boolean" }) }, async clientFactory() {
        entered.resolve(); await resume.promise;
        return { async query() { starts++; return true; }, async [Symbol.asyncDispose]() { done.resolve(); } };
      } },
    } });
    model.reply = () => model.calls.length === 1 ? requestRead("ownership", "synthetic.query") : answer();
    const handle = await runner.createConversation();
    await handle.sendMessage({ text: "Synthetic ownership check" });
    await entered.promise;
    const path = target === "conversation file" ? join(f.recordDirectory, "conversations", `${handle.conversationId}.jsonl`)
      : join(f.recordDirectory, "locks", "conversations.lock");
    await rename(path, `${path}.displaced`);
    await writeFile(path, "", { mode: 0o600, flag: "wx" });
    resume.resolve(); await done.promise;
    assert.equal(starts, 0, "the unaudited client method must not start");
    await assert.rejects(handle.stop(), { code: "IO_FAILED" });
  });

test("a QuickJS deadline closes a nested client read still waiting for the real file queue", async t => {
  const model = modelFixture(t), f = await conversationFixture(t);
  const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let starts = 0;
  const checkOwnership = ConversationExecution.prototype.checkOwnership;
  t.mock.method(ConversationExecution.prototype, "checkOwnership", function (this: ConversationExecution, ...args: [] | [() => unknown]) {
    // Only the nested method has a start callback. Its real ownership check is queued
    // synchronously behind this blocker, before the blocker signals that it has the queue.
    if (args.length) void this.file.update(async () => { waiting.resolve(); await release.promise; }).catch(waiting.reject);
    return Reflect.apply(checkOwnership, this, args);
  });
  const services = { chat: createChatService(), bridge: { description: "Synthetic Service", audits: {}, operations: { query: operation("read", "Read", noArguments, { type: "boolean" }) }, async clientFactory() {
    return { async query() { starts++; return true; }, async [Symbol.asyncDispose]() {} };
  } } };
  const runner = createConversationRunner({ ...injectedOptions(f.options), services });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [{ type: "tool.request", callId: "deadline", data: {
    name: "run_code", arguments: { title: "Synthetic deadline", code: "return await bridge.query({});" },
  } }] } : answer();
  const handle = await runner.createConversation();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const observation = new AbortController();
  try {
    await handle.sendMessage({ text: "Synthetic ownership wait" });
    const ended = terminal(handle, AbortSignal.any([observation.signal, AbortSignal.timeout(30_000)]),
      "No nested ownership check or durable turn end; the test did not drain");
    const queued = await Promise.race([waiting.promise.then(() => true), ended.then(() => false)]);
    assert.ok(queued, "The turn ended before the nested ownership check reached the file queue");
    assert.equal(starts, 0, "the queued ownership check has not started the dependency");
    // Fire the SDK timer while the ownership check is still queued, then allow it to recheck.
    t.mock.timers.tick(600_000);
    release.resolve();
    await ended;
  } finally {
    release.resolve();
    observation.abort();
  }
  const response = (await conversationRows(f.recordDirectory, handle.conversationId)).find(r => r.type === "tool.response" && r.callId === "deadline");
  assert.ok(response?.type === "tool.response" && response.status === "failed");
  assert.match(JSON.stringify(response.result), /"code":"CODE_TIMEOUT"/);
  assert.equal(starts, 0, "the expired nested method must not start when ownership is rechecked");
});

test("stop during an admitted factory disposes the obtained client and never opens later factories or runs the tool", async t => {
  const model = modelFixture(t), f = await conversationFixture(t);
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let disposed = 0;
  t.after(() => finish.resolve());
  const runner = createConversationRunner({ ...injectedOptions(f.options), services: {
    chat: createChatService(),
    first: { description: "Synthetic scoped test service.", audits: {}, operations: { read: operation("read", "Read", noArguments, {}) }, async clientFactory() {
      entered.resolve(); await finish.promise; return { async read() { assert.fail("operation started after stop"); }, async [Symbol.asyncDispose]() { disposed++; } };
    } },
    second: { description: "Synthetic scoped test service.", audits: {}, async clientFactory() { return assert.fail("later factory opened after stop"); } },
  } });
  model.reply = () => requestRead("stop", "first.read");
  const handle = await runner.createConversation();
  await handle.sendMessage({ text: "Stop an in-flight factory" });
  await entered.promise;
  await handle.stop(); finish.resolve();
  const row = await terminal(handle);
  assert.equal("status" in row && row.status, "stopped");
  assert.equal(disposed, 1);
  assert.equal(model.calls.length, 1);
});
