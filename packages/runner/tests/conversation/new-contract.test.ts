import { publishedTotals } from "./fixture-summary.ts";
import { recordsJsonl } from "../record-view.ts";
import { requireRecord, jsonObject } from "../record-view.ts";
import type { ConversationRecordOf as RecordOf } from "../record-view.ts";
/** New public contract: lightweight identities, durable facts, independent readers and immutable results. */
import assert from "node:assert/strict";
import test from "node:test";
import { hangGuardMs } from "../hang-guard.ts";
import { appendFile, lstat, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Ajv from "ajv";
import { type Conversation } from "../../index.ts";
import type { FixtureRecord as RunRecord } from "../record-check.ts";
import { checkFixtureRecord as checkRunRecord } from "../record-check.ts";
import { checkConversationRunResult } from "../../conversation/results.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { io } from "../../store/files.ts";
import { runIdEntropy } from "../../store/ids.ts";
import { code, isRawConversationPath } from "../fixtures.ts";
import { createConversationRunner, answer, conversationFixture, conversationRows, modelFixture, noArguments, requestTool, send, until } from "./fixtures.ts";

async function through(conversation: Conversation, predicate: (record: RunRecord) => boolean): Promise<RunRecord[]> {
  const observation = new AbortController(), timer = setTimeout(() => observation.abort(), hangGuardMs), records: RunRecord[] = [];
  try {
    for await (const record of conversation.subscribeRecords({ signal: observation.signal })) {
      records.push(record); if (predicate(record)) return records;
    }
    assert.fail("Record condition did not settle");
  } finally { observation.abort(); clearTimeout(timer); }
}
const terminal = (record: { type: string }) => record.type === "turn.end";

test("create is info-only, get is metadata-only, and summaries strictly read only their result file", async t => {
  const model = modelFixture(t), f = await conversationFixture(t);
  assert.deepEqual(Object.keys(f.runner).sort(), ["createConversation", "getConversation", "listConversations", "rebuildConversationResults"]);
  const conversation = await f.runner.createConversation(), conversationId = conversation.conversationId;
  assert.ok(Object.isFrozen(conversation));
  assert.deepEqual(Object.keys(conversation).sort(), ["conversationId", "decide", "getSummary", "listRunResults", "sendMessage", "stop", "subscribeRecords"]);
  const raw = await conversationRows(f.recordDirectory, conversationId);
  assert.equal(raw.length, 1); assert.equal(raw[0].type, "conversation.info"); assert.equal(raw[0].sequence, 1);
  assert.equal(raw[0].conversationId, conversationId); assert.ok(checkRunRecord(raw[0]));
  assert.equal(model.calls.length, 0);
  const initial = await conversation.getSummary();
  assert.deepEqual(await conversation.listRunResults(), initial.results);
  assert.equal(initial.runCount, 0); assert.equal(initial.updatedAt, raw[0].at); assert.equal(publishedTotals(initial).tokenUsage.requests, 0);
  const rows = (await readFile(join(f.recordDirectory, "results", "conversations", `${conversationId}.jsonl`), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows, [{ type: "conversation.info", conversationId: conversationId, createdAt: raw[0].at, updatedAt: raw[0].at }]);
  const cold = createConversationRunner(f.options), open = io.open;
  let rawOpens = 0, compiled = 0;
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    if (String(args[0]).endsWith(`/conversations/${conversationId}.jsonl`) && isRawConversationPath(args[0])) rawOpens++;
    return open(...args);
  });
  t.mock.method(Ajv.prototype, "compile", () => { compiled++; throw new Error("No history compilation in lookup"); });
  const handle = (await cold.getConversation({ conversationId: conversationId }))!;
  assert.equal(handle.conversationId, conversationId); assert.deepEqual(await handle.getSummary(), initial);
  assert.deepEqual(await handle.listRunResults(), initial.results);
  await assert.rejects(Reflect.apply(handle.listRunResults, handle, [{}]), code("INVALID_ARGUMENT"));
  assert.deepEqual(await cold.listConversations(), [initial]); assert.equal(rawOpens, 0); assert.equal(compiled, 0);
  await rm(join(f.recordDirectory, "results", "conversations", `${conversationId}.jsonl`));
  assert.ok(await cold.getConversation({ conversationId: conversationId }));
  await assert.rejects(handle.getSummary(), code("INVALID_DATA"));
  assert.equal(await cold.getConversation({ conversationId: "missing" }), null);
});

test("a forced candidate cannot resurrect an orphaned result collection after raw identity loss", async t => {
  const model = modelFixture(t), f = await conversationFixture(t);
  t.mock.method(runIdEntropy, "bytes", () => new Uint8Array(8));
  const conversation = await f.runner.createConversation(), conversationId = conversation.conversationId;
  assert.equal(conversationId, "r00000000"); await conversation.sendMessage({ text: "Old input" }); await through(conversation, terminal);
  for (let n = 0; (await conversation.getSummary()).runCount !== 1; n++) { assert.ok(n < 1000); await delay(5); }
  const resultPath = join(f.recordDirectory, "results", "conversations", `${conversationId}.jsonl`), resultBytes = await readFile(resultPath);
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const path = join(f.recordDirectory, "conversations", `${conversationId}.jsonl`); await rm(path);
  const cold = createConversationRunner(f.options);
  const published = await conversation.getSummary();
  const stat = io.lstat, canonical = await realpath(f.recordDirectory);
  const rawStat = t.mock.method(io, "lstat", (...args: Parameters<typeof io.lstat>) => {
    assert.ok(!String(args[0]).startsWith(join(canonical, "conversations")), "list must not inspect raw paths");
    return stat(...args);
  });
  assert.deepEqual(await cold.listConversations(), [published]); rawStat.mock.restore();
  assert.equal(await cold.getConversation({ conversationId: conversationId }), null);
  await assert.rejects(cold.createConversation(), code("IO_FAILED"));
  await assert.rejects(lstat(path), { code: "ENOENT" }); assert.deepEqual(await readFile(resultPath), resultBytes);
  assert.deepEqual(await cold.listConversations(), [published]); assert.equal(model.calls.length, 1);
  await conversationTesting.releaseOwner(canonical);
  await cold.rebuildConversationResults();
  assert.deepEqual(await cold.listConversations(), []);
  await assert.rejects(lstat(resultPath), { code: "ENOENT" });
});

test("bound commands reject hostile option bags before IO without invoking caller callbacks", async t => {
  const f = await conversationFixture(t), handle = await f.runner.createConversation(); let callbacks = 0, accesses = 0;
  const trap = () => { callbacks++; throw new Error("Caller callback"); }, revoke = (value: object) => { const p = Proxy.revocable(value, {}); p.revoke(); return p.proxy; };
  const approval = { type: "tool.decision", callIds: ["synthetic"], decision: "approve" };
  const invalid = [Object.defineProperty({}, "text", { enumerable: true, get: trap }), revoke({ text: "A" }), { text: " " }, { text: "\ud800" },
    { approval: revoke(approval) }, { approval: Object.defineProperty({ ...approval }, "extra", { value: 1 }) },
    { approval: { ...approval, [Symbol("extra")]: true } }, { approval, text: "mixed" }, { text: "A", conversationId: "other" }];
  const mocks = Object.keys(io).map(key => t.mock.method(io, key as keyof typeof io, () => { accesses++; throw new Error("Invalid command reached IO"); }));
  try {
    for (const input of invalid) await assert.rejects(handle.sendMessage(input as never), cause => {
      assert.ok(code("INVALID_ARGUMENT")(cause)); assert.equal((cause as { conversationId?: string }).conversationId, handle.conversationId); return true;
    });
    await assert.rejects(Reflect.apply(handle.sendMessage, handle, []), code("INVALID_ARGUMENT"));
    await assert.rejects(Reflect.apply(handle.sendMessage, handle, [{ text: "A" }, {}]), code("INVALID_ARGUMENT"));
    await assert.rejects(Reflect.apply(handle.getSummary, handle, [{}]), code("INVALID_ARGUMENT"));
    await assert.rejects(Reflect.apply(handle.stop, handle, [{}]), code("INVALID_ARGUMENT"));
    const reader = handle.subscribeRecords({ signal: { aborted: false } as AbortSignal })[Symbol.asyncIterator]();
    await assert.rejects(reader.next(), code("INVALID_ARGUMENT"));
    assert.equal(callbacks, 0); assert.equal(accesses, 0);
  } finally { for (const mock of mocks) mock.mock.restore(); }
});

test("independent readers replay info, observe later input, and return cancels a pending next without stopping execution", async t => {
  const model = modelFixture(t), gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>(), f = await conversationFixture(t);
  model.reply = async () => { entered.resolve(); await gate.promise; return answer(); };
  const conversation = await f.runner.createConversation(), other = createConversationRunner(f.options), handle = (await other.getConversation({ conversationId: conversation.conversationId }))!;
  const a = new AbortController(), b = new AbortController();
  const one = conversation.subscribeRecords({ signal: a.signal })[Symbol.asyncIterator](), two = handle.subscribeRecords({ signal: b.signal })[Symbol.asyncIterator]();
  t.after(() => { a.abort(); b.abort(); gate.resolve(); });
  const first = await one.next(), copy = await two.next();
  assert.equal(first.value.type, "conversation.info"); assert.deepEqual(first, copy);
  first.value.at = "mutated"; assert.notEqual(first.value.at, copy.value.at);
  const waiting = one.next(); await one.return?.(); assert.equal((await waiting).done, true);
  await conversation.sendMessage({ text: "A" }); await entered.promise;
  assert.equal((await two.next()).value.type, "turn.user");
  b.abort(); assert.equal((await two.next()).done, true);
  gate.resolve(); await through(conversation, terminal);
  for (let n = 0; (await conversation.getSummary()).runCount !== 1; n++) { assert.ok(n < 1000); await delay(5); }
  assert.equal((await conversation.getSummary()).runCount, 1);
});

test("FIFO input identities come from accepted sequence, results start at FIFO turn.start and stop only captures current run", async t => {
  const model = modelFixture(t), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const thirdEntered = Promise.withResolvers<void>(), thirdRelease = Promise.withResolvers<void>();
  const f = await conversationFixture(t, { fixtureOperations: [{ name: "save", kind: "write", description: "Write", parameters: noArguments, resultSchema: { type: "number" },
    async invoke() { entered.resolve(); await release.promise; return -0; } }] });
  t.after(() => { release.resolve(); thirdRelease.resolve(); });
  model.reply = async () => {
    if (model.calls.length === 3) { thirdEntered.resolve(); await thirdRelease.promise; }
    return model.calls.length === 1 ? requestTool("save", "fixture_save") : answer();
  };
  const conversation = await f.runner.createConversation(); await conversation.sendMessage({ text: "A" });
  await through(conversation, row => row.type === "tool.request");
  await conversation.decide({ callIds: ["save"], decision: "approve" });
  await entered.promise;
  await conversation.sendMessage({ text: "B" }); await conversation.sendMessage({ text: "C" }); await conversation.stop();
  const conversationId = conversation.conversationId;
  const thirdInput = (await conversationRows(f.recordDirectory, conversationId)).filter((r): r is RecordOf<"turn.user"> => r.type === "turn.user")[2].sequence;
  release.resolve(); await thirdEntered.promise;
  // A fresh reader replays B's terminal while C is already called but still gated: call count is not completion.
  const completed = through(conversation, record => (record.type === "turn.end" && record.status === "completed") && record.turnSequence === thirdInput);
  thirdRelease.resolve(); await completed;
  const raw = await conversationRows(f.recordDirectory, conversationId), inputs = raw.filter((r): r is RecordOf<"turn.user"> => r.type === "turn.user"), users = raw.filter(r => r.type === "turn.start");
  assert.deepEqual(inputs.map(r => r.message), ["A", "B", "C"]); assert.ok(inputs[1].sequence > 2);
  assert.deepEqual(users.map(r => r.turnSequence), inputs.map(r => r.sequence));
  assert.deepEqual(users.map(row=>row.instructions),[f.options.instructions,undefined,undefined]);
  assert.ok(raw.every(r => r.conversationId === conversationId && !("runId" in r)));
  const toolResult = requireRecord(raw.find((r): r is RecordOf<"tool.response"> => r.type === "tool.response"), "tool.response"); assert.ok(Object.is(toolResult.result, -0));
  const responses = raw.flatMap(row => row.type === "service.audit" && row.service === "chat" && row.event === "chat.response" ? [jsonObject(row.payload)] : []);
  assert.deepEqual(responses.map(payload => payload.status), ["completed", "completed", "completed"]);
  assert(responses.every(payload => !Object.hasOwn(payload, "output")));
  assert.equal(requireRecord(raw.find((r): r is RecordOf<"tool.request"> => r.type === "tool.request"), "tool.request").kind, "write");
  for (let n = 0; (await conversation.getSummary()).runCount !== 3; n++) { assert.ok(n < 1000); await delay(5); }
  const rows = (await readFile(join(f.recordDirectory, "results", "conversations", `${conversationId}.jsonl`), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, 4); assert.ok(rows.slice(1).every(checkConversationRunResult));
  assert.deepEqual(rows.slice(1).map(r => r.status), ["stopped", "completed", "completed"]);
  assert.deepEqual(rows.slice(1).map(r => r.turnSequence), inputs.map(r => r.sequence));
  assert.deepEqual(rows.slice(1).map(r => r.startedAt), users.map(r => r.at));
  assert.deepEqual(rows.slice(1).map(r => r.endedAt), raw.filter(terminal).map(r => r.at));
  assert.equal((await conversation.getSummary()).runCount, 3);
});

test("tail recovery atomically replaces inode, preserves complete bytes, invalidates old reader, and rebuild leaves tail untouched", async t => {
  modelFixture(t); const f = await conversationFixture(t), conversation = await f.runner.createConversation(), conversationId = conversation.conversationId;
  const path = join(f.recordDirectory, "conversations", `${conversationId}.jsonl`);
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const prefix = await readFile(path); await appendFile(path, '{"broken":');
  const before = await readFile(path), identity = await lstat(path), cold = createConversationRunner(f.options);
  await cold.rebuildConversationResults(); assert.deepEqual(await readFile(path), before);
  const handle = (await cold.getConversation({ conversationId: conversationId }))!, observation = new AbortController();
  const reader = handle.subscribeRecords({ signal: observation.signal })[Symbol.asyncIterator]();
  t.after(() => observation.abort()); assert.equal((await reader.next()).value.type, "conversation.info");
  const waiting = reader.next(); void waiting.catch(() => {});
  await handle.stop();
  assert.notEqual((await lstat(path)).ino, identity.ino); assert.deepEqual(await readFile(path), prefix);
  await assert.rejects(waiting, code("IO_FAILED"));
  const fresh = handle.subscribeRecords({ signal: observation.signal })[Symbol.asyncIterator]();
  assert.equal((await fresh.next()).value.sequence, 1); await fresh.return?.();
});

test("a completed turn still reads, rebuilds, and replays after its operation is removed", async t => {
  const model = modelFixture(t);
  let executions = 0;
  const f = await conversationFixture(t, { configureServices: () => ({}), fixtureOperations: [{
    name: "save", kind: "write", description: "Save a synthetic value", parameters: noArguments,
    resultSchema: { type: "number" }, invoke: () => ++executions,
  }] });
  model.reply = () => model.calls.length === 1 ? requestTool("archived-call", "fixture_save") : answer();
  const { runId } = await send(f.runner, { text: "Save a value" });
  const handle = (await f.runner.getConversation({ conversationId: runId }))!;
  await until(f.runner, runId, v => !!v.pendingApprovals?.length);
  await handle.decide({ callIds: ["archived-call"], decision: "approve" });
  await until(f.runner, handle.conversationId, v => v.status === "idle");
  const before = await handle.listRunResults();
  assert.equal(before.length, 1);
  assert.equal(before[0].status, "completed");
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));

  const cold = createConversationRunner({ ...f.options, fixtureOperations: [] });
  const restored = (await cold.getConversation({ conversationId: handle.conversationId }))!;
  const archived = await through(restored, row => row.type === "turn.end");
  assert(archived.some(row => row.type === "tool.request" && row.name === "fixture_save"));
  await cold.rebuildConversationResults();
  assert.deepEqual(await restored.listRunResults(), before);
  await restored.sendMessage({ text: "Continue" });
  await until(cold, handle.conversationId, v => v.status === "idle");
  const replay = model.calls[2].native;
  assert.deepEqual(replay.tools, []);
  assert(replay.input.some(item => item.type === "function_call" && item.name === "fixture_save" && item.call_id === "archived-call"));
  assert(replay.input.some(item => item.type === "function_call_output" && item.call_id === "archived-call"));
  assert.equal(executions, 1);
});

test("recovery of a saved proposal retains write policy after registry removal and never reruns old tools", async t => {
  const model = modelFixture(t); let executions = 0;
  const f = await conversationFixture(t, { fixtureOperations: [{ name: "lookup", description: "Write", kind: "write", parameters: noArguments,
    resultSchema: {}, invoke() { executions++; return true; } }] });
  model.reply = () => requestTool("write-full", "fixture_lookup");
  const conversation = await f.runner.createConversation(); await conversation.sendMessage({ text: "A" });
  await through(conversation, record => record.type === "tool.request");
  await conversationTesting.flush(await realpath(f.recordDirectory), conversation.conversationId);
  const conversationId = conversation.conversationId, path = join(f.recordDirectory, "conversations", `${conversationId}.jsonl`), rows = await conversationRows(f.recordDirectory, conversationId);
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const prefix = rows.slice(0, rows.findIndex(r => r.type === "tool.request") + 1), text = recordsJsonl(prefix);
  await writeFile(path, text); const cold = createConversationRunner({ ...f.options, fixtureOperations: [] }), handle = (await cold.getConversation({ conversationId: conversationId }))!;
  await cold.rebuildConversationResults(); await handle.stop();
  const recovered = await conversationRows(f.recordDirectory, conversationId);
  assert.equal(requireRecord(recovered.find((r): r is RecordOf<"tool.request"> => r.type === "tool.request"), "tool.request").kind, "write");
  assert.equal(jsonObject(requireRecord(recovered.find((r): r is RecordOf<"tool.response"> => r.type === "tool.response"), "tool.response").result).code, "RESULT_UNAVAILABLE");
  const end=recovered.at(-1);assert(end?.type==="turn.end"&&end.status==="failed"&&end.errorCode==="INTERRUPTED");
  assert.equal(executions,0);assert.equal(model.calls.length,1);
  const result = JSON.parse((await readFile(join(f.recordDirectory, "results", "conversations", `${conversationId}.jsonl`), "utf8")).trim().split("\n").at(-1)!);
  assert.equal(result.status, "failed"); assert.equal(result.errorCode, "INTERRUPTED");
});
