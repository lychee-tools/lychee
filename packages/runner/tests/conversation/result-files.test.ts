import { fixtureMetrics, publishedTotals } from "./fixture-summary.ts";
import { recordsJsonl, conversationRecord, present } from "../record-view.ts";
import { createConversationRunner, getSummary, send, stop } from "./fixtures.ts";
/** Persisted-only summary reads, execution-independent diagnostics, explicit maintenance and cold performance. */
import assert from "node:assert/strict";
import Ajv from "ajv";
import { appendFile, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { testGuardMs } from "../hang-guard.ts";
import type { TestRecord as RunRecord } from "../record-view.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { ConversationFile } from "../../conversation/files.ts";
import { io } from "../../store/files.ts";
import { code, isRawConversationPath } from "../fixtures.ts";
import { answer, conversationFixture, conversationRows, modelFixture, noArguments, requestTool, snapshot, until } from "./fixtures.ts";

const pathOf = (root: string, conversationId: string) => join(root, "conversations", `${conversationId}.jsonl`);
const indexOf = (root: string, conversationId: string) => join(root, "results", "conversations", `${conversationId}.jsonl`);
const jsonl = (rows: unknown[]) => recordsJsonl(rows);
async function finished(t: Parameters<typeof conversationFixture>[0]) {
  const model = modelFixture(t), f = await conversationFixture(t), { runId } = await send(f.runner, { text: "A" });
  await until(f.runner, runId, v => v.status === "idle");
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  return { ...f, runId, model, cold: createConversationRunner(f.options) };
}
async function indexRows(root: string, conversationId: string) { return (await readFile(indexOf(root, conversationId), "utf8")).trim().split("\n").map(line => JSON.parse(line)); }

test("append and explicit rebuild produce identical immutable rows and independent get/list copies", async t => {
  const f = await finished(t), initial = await readFile(indexOf(f.recordDirectory, f.runId)), source = await readFile(pathOf(f.recordDirectory, f.runId));
  const rows = await indexRows(f.recordDirectory, f.runId);
  assert.deepEqual(rows.map(row => row.type), ["conversation.info", "run.result"]);
  assert.equal(rows[1].status, "completed");
  assert.deepEqual(Object.keys(rows[1].summary).sort(), ["chat", "llm", "storage"]);
  assert.equal(/sourceBytes|sourceSequence|terminalSequence|schemaVersion|pending|outcome/.test(JSON.stringify(rows)), false);
  await f.cold.rebuildConversationResults(); assert.deepEqual(await readFile(indexOf(f.recordDirectory, f.runId)), initial);
  assert.deepEqual(await readFile(pathOf(f.recordDirectory, f.runId)), source); assert.equal(f.model.calls.length, 1);
  const first = (await getSummary(f.cold, f.runId))!, expected = structuredClone(first);
  assert(first.latestResult);
  fixtureMetrics(first.latestResult.summary).chat.tokenUsage.inputTokens = 900;
  fixtureMetrics(first.results[0].summary).llm.webSearchUsage.searchCalls = 99;
  fixtureMetrics(first.results[0].summary).storage.writeStats.commits = 100;
  const listed = await f.cold.listConversations(); assert.deepEqual(listed, [expected]);
  fixtureMetrics(listed[0].results[0].summary).chat.tokenUsage.requests = 999;
  assert.deepEqual(await getSummary(f.cold, f.runId), expected);
  const owner = createConversationRunner(f.options); await send(owner, { runId: f.runId, text: "B" });
  await until(owner, f.runId, v => v.status === "idle" && v.messages.length === 4);
  const appended = await readFile(indexOf(f.recordDirectory, f.runId)); assert.deepEqual(appended.subarray(0, initial.length), initial);
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory)); await f.cold.rebuildConversationResults();
  assert.equal((await indexRows(f.recordDirectory, f.runId)).length, 3); assert.deepEqual(await readFile(indexOf(f.recordDirectory, f.runId)), appended);
});

test("8 rebuilt histories exceeding 200MB have zero raw opens and historical schema compilation in cold/repeated list/get", { timeout: testGuardMs }, async t => {
  const model = modelFixture(t), f = await conversationFixture(t, { tools: [{ name: "lookup", description: "Read", parameters: noArguments, resultSchema: { type: "number" }, execute: () => ({ status: "completed", result: 1 }) }] });
  model.reply = () => model.calls.length === 1 ? requestTool() : answer();
  const { runId } = await send(f.runner, { text: "A" }); await until(f.runner, runId, v => v.status === "idle");
  const template: RunRecord[] = await conversationRows(f.recordDirectory, runId); await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  await rm(pathOf(f.recordDirectory, runId)); await rm(indexOf(f.recordDirectory, runId));
  const large = "x".repeat(26_000_000);
  for (let i = 0; i < 8; i++) {
    const conversationId = `r0000000${i}`, rows: RunRecord[] = template.map(row => ({ ...row, conversationId: conversationId })), terminal = rows.pop()!;
    assert.ok(terminal.type !== "conversation.info");
    rows.push({ conversationId: conversationId, sequence: terminal.sequence, at: terminal.at, type: "runner.log", level: "info", event: large });
    rows.push({ ...terminal, sequence: terminal.sequence + 1 });
    await writeFile(pathOf(f.recordDirectory, conversationId), jsonl(rows), { mode: 0o600 });
  }
  const cold = createConversationRunner(f.options); await cold.rebuildConversationResults();
  const anotherCold = createConversationRunner(f.options);
  let sourceOpens = 0, compiled = 0; const open = io.open, compile = Ajv.prototype.compile;
  t.mock.method(io, "open", (...args: Parameters<typeof io.open>) => { if (isRawConversationPath(args[0])) sourceOpens++; return open(...args); });
  t.mock.method(Ajv.prototype, "compile", function(this: Ajv, ...args: Parameters<Ajv["compile"]>) { compiled++; return Reflect.apply(compile, this, args); });
  for (const handle of [cold, cold, anotherCold]) {
    const rows = await handle.listConversations(); assert.equal(rows.length, 8);
    for (const row of rows) {
      assert.equal("status" in row, false); assert.equal(row.runCount, 1); assert.equal(publishedTotals(row).tokenUsage.requests, 2);
      assert.deepEqual(await getSummary(handle, row.conversationId), row);
    }
  }
  assert.equal(sourceOpens, 0); assert.equal(compiled, 0);
});

for (const state of ["header", "queued", "running", "idle-queued"] as const) test(`rebuild preserves ${state}; summary time stays at last summary while live state stays in chat`, async t => {
  const f = await finished(t), all = await conversationRows(f.recordDirectory, f.runId);
  const terminalAt = present(all.at(-1)).at;
  const rows = state === "idle-queued" ? all.slice() : all.slice(0, state === "running" ? 4 : 1);
  if (state === "queued" || state === "idle-queued") rows.push({ conversationId: f.runId, sequence: rows.length + 1, at: "2020-01-01T00:00:00.000Z", type: "turn.user", message: "waiting" });
  await writeFile(pathOf(f.recordDirectory, f.runId), jsonl(rows));
  const source = await readFile(pathOf(f.recordDirectory, f.runId)); await f.cold.rebuildConversationResults();
  const summary = (await getSummary(f.cold, f.runId))!, view = await snapshot(f.cold, f.runId);
  assert.deepEqual(await f.cold.listConversations(), [summary]);
  assert.equal(view.status, state === "running" ? "running" : "idle");
  assert.equal(summary.updatedAt, state === "idle-queued" ? terminalAt : all[0].at);
  assert.equal(summary.runCount, state === "idle-queued" ? 1 : 0);
  assert.equal(publishedTotals(summary).tokenUsage.requests, state === "idle-queued" ? 1 : 0);
  assert.equal("status" in summary, false); assert.equal("pendingInputs" in summary, false);
  assert.deepEqual(await readFile(pathOf(f.recordDirectory, f.runId)), source); assert.equal(f.model.calls.length, 1);
});

test("live stop does not publish an in-progress result or persist stop intent", async t => {
  const model = modelFixture(t), f = await conversationFixture(t);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  model.reply = async () => { entered.resolve(); await release.promise; return answer(); };
  const { runId } = await send(f.runner, { text: "Synthetic" }); await entered.promise;
  const path = pathOf(f.recordDirectory, runId), source = await readFile(path);
  const before = await getSummary(f.runner, runId);
  assert(before);
  assert.equal(before.runCount, 0); assert.equal(before.updatedAt, before.createdAt); assert.equal(before.latestResult, null);
  await stop(f.runner, { runId });
  assert.equal((await snapshot(f.runner, runId)).status, "stopping");
  assert.deepEqual(await getSummary(f.runner, runId), before);
  assert.deepEqual(await f.runner.listConversations(), [before]);
  assert.deepEqual(await readFile(path), source);
  release.resolve(); await until(f.runner, runId, view => view.status === "idle");
  const after = await getSummary(f.runner, runId), end = (await conversationRows(f.recordDirectory, runId)).at(-1);
  assert(after);
  assert(end?.type === "turn.end" && end.status === "stopped");
  assert.equal(after.runCount, 1); assert.equal(after.latestResult?.status, "stopped");
  assert.equal(after.updatedAt, end.at);
});

test("failed/stopped/recovered turns deduplicate audits; unfinished usage stays out of persisted totals", async t => {
  const f = await finished(t), original = await conversationRows(f.recordDirectory, f.runId), rows = original.slice(0, 4);
  const response = { type: "llm.response", callId: "partial-search", data: { operation: "search", response: { status: "failed", error: { code: "TRANSPORT", message: "Synthetic" } },
    metadata: { elapsedMs: 1, tokenUsage: { inputTokens: 12, outputTokens: 3 }, webSearchUsage: { searchCalls: 2, complete: false } } } };
  const push = (value: object) => rows.push(conversationRecord({ conversationId: f.runId, sequence: rows.length + 1, at: original[0].at, ...value }));
  push(response); push(response); push({ type: "turn.end", turnSequence: 2, status: "failed", errorCode: "MODEL_FAILED", errorMessage: "Failed" });
  const next = rows.length + 1; push({ type: "turn.user", message: "B" }); push({ type: "turn.start", turnSequence: next });
  push({ type: "llm.request", callId: "request-only", data: { operation: "search", request: { query: "Synthetic", outputSchema: { type: "object" } }, timeoutMs: 300_000, parameters: {} } });
  push({ type: "turn.end", turnSequence: next, status: "stopped" });
  const active = rows.length + 1; push({ type: "turn.user", message: "C" }); push({ type: "turn.start", turnSequence: active });
  push({ type: "llm.response", callId: "unknown", data: { operation: "generate", response: { status: "failed", error: { code: "TRANSPORT", message: "Synthetic" } }, metadata: { elapsedMs: 1 } } });
  await writeFile(pathOf(f.recordDirectory, f.runId), jsonl(rows)); await f.cold.rebuildConversationResults();
  let summary = (await getSummary(f.cold, f.runId))!; assert.equal(summary.runCount, 2);
  assert.deepEqual(summary.results.map(row => [fixtureMetrics(row.summary).chat.tokenUsage.requests, fixtureMetrics(row.summary).llm.tokenUsage.requests]), [[1, 1], [0, 1]]);
  assert.deepEqual(publishedTotals(summary).tokenUsage, { requests: 3, incompleteRequests: 3, inputTokens: 12, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
  assert.deepEqual(publishedTotals(summary).webSearchUsage, { searchCalls: 2, incompleteRequests: 2 });
  await stop(f.cold, { runId: f.runId }); summary = (await getSummary(f.cold, f.runId))!;
  assert.equal(summary.runCount, 3); assert.equal(publishedTotals(summary).tokenUsage.requests, 4);
  assert.deepEqual((await indexRows(f.recordDirectory, f.runId)).slice(1).map(row => row.status), ["failed", "stopped", "failed"]);
  assert.equal(f.model.calls.length, 1);
});

test("source suffixes, torn tails and invalid raw bodies do not change summary; only rebuild validates raw", async t => {
  const f = await finished(t), path = pathOf(f.recordDirectory, f.runId), expected = await getSummary(f.cold, f.runId);
  await appendFile(path, '{"torn":'); const torn = await readFile(path), index = await readFile(indexOf(f.recordDirectory, f.runId));
  assert.deepEqual(await getSummary(f.cold, f.runId), expected);
  await f.cold.rebuildConversationResults(); assert.deepEqual(await readFile(path), torn); assert.deepEqual(await readFile(indexOf(f.recordDirectory, f.runId)), index);
  await writeFile(path, "bad\n");
  assert.deepEqual(await f.cold.listConversations(), [expected]); assert.deepEqual(await getSummary(f.cold, f.runId), expected);
  await assert.rejects(f.cold.rebuildConversationResults(), code("INVALID_DATA"));
  assert.equal(await readFile(path, "utf8"), "bad\n"); assert.deepEqual(await readFile(indexOf(f.recordDirectory, f.runId)), index);
});

for (const failure of ["missing-initial-info", "missing-after-finish", "corrupt", "terminal-write"] as const) test(`${failure}: summary failure never repairs implicitly, hides errors through owner memory or replays execution`, async t => {
  const model = modelFixture(t), f = await conversationFixture(t), current: { recorder?: ConversationFile } = {}; let warnings = 0;
  const append = ConversationFile.prototype.append;
  t.mock.method(ConversationFile.prototype, "append", function(this: ConversationFile, ...args: Parameters<typeof append>) {
    current.recorder = this; return Reflect.apply(append, this, args);
  });
  t.mock.method(process, "emitWarning", (message: unknown, options: unknown) => { warnings++; assert.match(String(message), /conversation.result_append/); assert.equal((options as { code: string }).code, "RUNNER_CONVERSATION_RESULT"); });
  const write = io.write;
  const injection = t.mock.method(io, "write", (handle: Parameters<typeof io.write>[0], bytes: Buffer) => {
    if (failure === "missing-initial-info" && bytes.toString().includes('"createdAt"')
      || failure === "terminal-write" && bytes.toString().includes('"type":"run.result"')) return Promise.reject(new Error("Synthetic summary failure"));
    return write(handle, bytes);
  });
  if (failure === "missing-initial-info") {
    await assert.rejects(f.runner.createConversation(), code("IO_FAILED"));
    assert.equal(model.calls.length, 0); assert.equal(warnings, 0);
    injection.mock.restore(); await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
    const cold = createConversationRunner(f.options); await cold.rebuildConversationResults();
    assert.equal((await cold.listConversations())[0].runCount, 0); return;
  }
  const { runId } = await send(f.runner, { text: "A" }); await until(f.runner, runId, v => v.status === "idle");
  const path = indexOf(f.recordDirectory, runId);
  if (failure === "missing-after-finish") await rm(path);
  if (failure === "corrupt") await writeFile(path, "bad\n");
  const previous = await readFile(path).catch(() => null), recorder = current.recorder!, firstFault = recorder.resultFault;
  if (failure === "terminal-write") assert.ok(firstFault);
  if (failure !== "terminal-write") {
    await assert.rejects(getSummary(f.runner, runId), code("INVALID_DATA"));
    if (failure === "missing-after-finish") assert.deepEqual(await f.runner.listConversations(), []);
    else await assert.rejects(f.runner.listConversations(), code("INVALID_DATA"));
  } else assert.equal((await getSummary(f.runner, runId))!.runCount, 0, "valid but lagging summary is a maintenance responsibility");
  injection.mock.restore();
  await send(f.runner, { runId, text: "B" }); await until(f.runner, runId, v => v.status === "idle" && v.messages.length === 4);
  assert.equal(model.calls.length, 2);
  assert.deepEqual(await readFile(path).catch(() => null), previous, "a faulted recorder never skips the failed turn and advances past its hole");
  if (failure !== "terminal-write") {
    await assert.rejects(getSummary(f.runner, runId), code("INVALID_DATA"));
  }
  assert.equal(warnings, 1); // one warning for each recorder's continuous summary fault
  assert.ok(recorder.resultFault); assert.equal(recorder.fault, undefined);
  if (firstFault) assert.equal(recorder.resultFault, firstFault, "the original fault remains latched after later successful source turns");
  const source = await readFile(pathOf(f.recordDirectory, runId));
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const cold = createConversationRunner(f.options); await cold.rebuildConversationResults();
  assert.equal((await getSummary(cold, runId))!.runCount, 2);
  assert.deepEqual(await readFile(pathOf(f.recordDirectory, runId)), source); assert.equal(model.calls.length, 2);
  await send(cold, { runId, text: "C" }); await until(cold, runId, v => v.status === "idle" && v.messages.length === 6);
  assert.equal((await getSummary(cold, runId))!.runCount, 3);
  assert.equal(model.calls.length, 3); assert.equal(warnings, 1, "a rebuilt summary and new owner permit normal future appends");
});

test("failed atomic rebuild retains old summary and source and releases maintenance ownership", async t => {
  const f = await finished(t), source = await readFile(pathOf(f.recordDirectory, f.runId)), previous = await readFile(indexOf(f.recordDirectory, f.runId));
  const rename = io.rename;
  const mock = t.mock.method(io, "rename", (...args: Parameters<typeof io.rename>) => String(args[1]).includes("/results/conversations/")
    ? Promise.reject(new Error("Synthetic publication failure")) : rename(...args));
  await assert.rejects(f.cold.rebuildConversationResults(), code("IO_FAILED"));
  assert.deepEqual(await readFile(pathOf(f.recordDirectory, f.runId)), source); assert.deepEqual(await readFile(indexOf(f.recordDirectory, f.runId)), previous);
  mock.mock.restore(); await f.cold.rebuildConversationResults(); assert.equal(f.model.calls.length, 1);
});

test("rebuild is lazy on absent roots and contends with owner without executing pending work", async t => {
  modelFixture(t); const f = await conversationFixture(t); await f.runner.rebuildConversationResults();
  await assert.rejects(stat(f.recordDirectory), { code: "ENOENT" });
  const { runId } = await send(f.runner, { text: "A" }); await until(f.runner, runId, v => v.status === "idle");
  await assert.rejects(f.runner.rebuildConversationResults(), code("RUN_BUSY"));
  await assert.rejects(createConversationRunner(f.options).rebuildConversationResults(), code("RUN_BUSY"));
  await assert.rejects(Reflect.apply(f.runner.rebuildConversationResults, f.runner, [{}]), code("INVALID_ARGUMENT"));
});

test("source fsync precedes derived turn writes, and summary faults do not fail durable execution", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), write = io.write, sync = io.sync;
  let terminalFd: number | undefined, synced = false, attempted = false;
  t.mock.method(process, "emitWarning", () => {});
  t.mock.method(io, "write", async (handle: Parameters<typeof io.write>[0], bytes: Buffer) => {
    if (bytes.toString().includes('"type":"turn.end"')) terminalFd = handle.fd;
    if (bytes.toString().includes('"type":"run.result"')) {
      attempted = true; assert.equal(synced, true); throw new Error("Synthetic derived write failure");
    }
    return write(handle, bytes);
  });
  t.mock.method(io, "sync", async (handle: Parameters<typeof io.sync>[0]) => {
    await sync(handle); if (handle.fd === terminalFd) synced = true;
  });
  const { runId } = await send(f.runner, { text: "A" }); await until(f.runner, runId, v => v.status === "idle");
  assert.equal(attempted, true); assert.equal(synced, true); assert.equal(model.calls.length, 1);
  const end = (await conversationRows(f.recordDirectory, runId)).at(-1);
  assert(end?.type === "turn.end" && end.status === "completed");
  assert.equal((await getSummary(f.runner, runId))!.runCount, 0);
});

for (const placement of ["same turn", "different turns"] as const) test(`usage precision on rebuild: ${placement}`, async t => {
  const f = await finished(t), rows = (await conversationRows(f.recordDirectory, f.runId)).slice(0, 4), at = rows[0].at;
  const push = (value: object) => rows.push(conversationRecord({ conversationId: f.runId, sequence: rows.length + 1, at, ...value }));
  const response = (callId: string, inputTokens: number) => ({ type: "llm.response", callId, data: { operation: "generate",
    response: { status: "failed", error: { code: "TRANSPORT", message: "Synthetic" } }, metadata: { elapsedMs: 1, tokenUsage: { inputTokens, outputTokens: 0 } } } });
  const end = (turnSequence: number) => ({ type: "turn.end", turnSequence, status: "failed", errorCode: "MODEL_FAILED", errorMessage: "Failed" });
  push(response("huge", Number.MAX_SAFE_INTEGER));
  let turnSequence = 2;
  if (placement === "different turns") {
    push(end(turnSequence));
    turnSequence = rows.length + 1;
    push({ type: "turn.user", message: "B" }); push({ type: "turn.start", turnSequence });
  }
  push(response("one", 1)); push(end(turnSequence));
  const path = pathOf(f.recordDirectory, f.runId), indexPath = indexOf(f.recordDirectory, f.runId), index = await readFile(indexPath);
  await writeFile(path, jsonl(rows)); const source = await readFile(path);
  if (placement === "same turn") {
    await assert.rejects(f.cold.rebuildConversationResults(), code("INVALID_DATA"));
    assert.deepEqual(await readFile(indexPath), index);
  } else {
    await f.cold.rebuildConversationResults();
    const summary = await getSummary(f.cold, f.runId);
    assert(summary);
    assert.deepEqual(summary.results.map(row => fixtureMetrics(row.summary).llm.tokenUsage.inputTokens), [Number.MAX_SAFE_INTEGER, 1]);
    assert.throws(() => publishedTotals(summary), /unsafe cumulative precision/);
  }
  assert.deepEqual(await readFile(path), source);
});

test("raw-only published fixture needs explicit rebuild; GET never creates its summary directory", async t => {
  const f = await conversationFixture(t), runId = "legacy-guid-id", at = "2026-01-01T00:00:00.000Z";
  await mkdir(join(f.recordDirectory, "conversations"), { recursive: true, mode: 0o700 });
  await writeFile(pathOf(f.recordDirectory, runId), jsonl([
    { conversationId: runId, at, sequence: 1, type: "conversation.info" },
    { conversationId: runId, at, sequence: 2, type: "turn.user", message: "A" },
  ]), { mode: 0o600 });
  await assert.rejects(getSummary(f.runner, runId), code("INVALID_DATA"));
  await assert.rejects(stat(join(f.recordDirectory, "results")), { code: "ENOENT" });
  await f.runner.rebuildConversationResults(); assert.equal((await getSummary(f.runner, runId))!.runCount, 0);
});
