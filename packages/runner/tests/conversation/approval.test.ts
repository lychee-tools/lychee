import { sandboxTool } from "./operation-fixtures.ts";
import { fixtureStorage } from "./fixtures.ts";
import { decisionFields, outcomeFields } from "./fixture-fields.ts";
import { publishedTotals } from "./fixture-summary.ts";
import { recordsJsonl } from "../record-view.ts";
import { requireRecord } from "../record-view.ts";
import type { ConversationRecordOf as RecordOf } from "../record-view.ts";
import { type ConversationTool, type ConversationToolContext, createConversationRunner, send, submitDecision, stop, isToolResult } from "./fixtures.ts";
/** Durable approval admission, native synthetic ledger writes, and conservative crash-prefix recovery. */
import assert from "node:assert/strict";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { captureDecisionCommand } from "../../conversation/decision.ts";
import type { ToolDecision } from "../../index.ts";
import { createStore } from "../fixtures/storage.ts";
import { storageConversation, storageAttempt } from "./storage-tools.ts";

import type { JsonValue } from "@lychee-tools/contract";
import { ConversationExecution } from "../../conversation/execute.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { io } from "../../store/files.ts";
import { code } from "../fixtures.ts";
import { answer, conversationFixture, conversationRows, modelFixture, noArguments, snapshot, until } from "./fixtures.ts";

const decide = (callId: string, decision: "approve" | "reject" = "approve", reason?: string): ToolDecision =>
  captureDecisionCommand({ callIds: [callId], decision, ...(reason === undefined ? {} : { reason }) });
const call = (callId: string, args: JsonValue = newProcurement as unknown as JsonValue) => ({ type: "tool.request" as const, callId, data: { name: "storage_applyChanges", arguments: { changes: [{ type: "create_procurement", ...args as { [key: string]: JsonValue } }] } } });
const newProcurement = { procurement: { id: "p0001", area: "synthetic", title: "synthetic", item_ids: [], pending_items: [] } };
function writeConfiguration(t: TestContext, execute?: (args: Record<string, JsonValue>, ctx: ConversationToolContext,
  native: (...args: unknown[]) => Promise<unknown>) => ReturnType<ConversationTool["execute"]>) {
  return storageConversation(t, "applyChanges", execute ? { async invoke(args, ctx, native) {
    return (await execute(args, ctx, native)).result;
  } } : {});
}
const parked = (runner: Parameters<typeof until>[0], runId: string, count = 1) => until(runner, runId, view => view.pendingApprovals?.length === count);
function outputs(model: ReturnType<typeof modelFixture>, callIndex: number) {
  return model.calls[callIndex].native.input.filter(item => item.type === "function_call_output").map(item => {
    assert(typeof item.output === "string");
    return { callId: item.call_id, body: JSON.parse(item.output) };
  });
}

test("write request yields with no service binding; pasted JSON remains FIFO text; exact approvals bypass FIFO and claim once", async t => {
  const model = modelFixture(t); let executed = 0, context!: ConversationToolContext;
  const f = await conversationFixture(t, { ...writeConfiguration(t, async (args, ctx, native) => {
    executed++; context = ctx;
    assert.ok(Object.isFrozen(args) && Object.isFrozen(args.changes));
    return { status: "completed", result: await native(args) as boolean };
  }) });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [call("native-a", newProcurement as unknown as JsonValue)] } : answer();
  const bytes = await readFile(f.ledgerFile), { runId } = await send(f.runner, { text: "A" });
  const first = await parked(f.runner, runId);
  assert.equal(first.status, "running"); assert.equal(executed, 0); assert.equal(model.calls.length, 1);
  assert.ok(first.messages.some(m => m.type === "tool.request" && m.kind === "write"));
  assert.deepEqual(await readFile(f.ledgerFile), bytes);
  const before = await conversationRows(f.recordDirectory, runId);
  assert.equal(before.some(r => String(r.type) === "tool.start" || r.type.startsWith("storage.") || r.type.startsWith("ledger.")), false);
  const declaration = model.calls[0].native.tools.find(tool => tool.name === "storage_applyChanges")!;
  assert.deepEqual(Object.keys(declaration).sort(), ["description", "name", "parameters", "type"]);
  assert.equal(declaration.strict, undefined); assert.equal(declaration.type, "function");
  const approval = decide("native-a"), pasted = JSON.stringify(approval);
  await send(f.runner, { runId, text: pasted }); await send(f.runner, { runId, text: "C" });
  assert.deepEqual((await snapshot(f.runner, runId)).pendingInputs.map(m => m.message), [pasted, "C"]);
  await assert.rejects(submitDecision(f.runner, runId, decide("unknown")), code("INVALID_ARGUMENT"));
  await assert.rejects(send(f.runner, { runId, approval, text: "mixed" } as never), code("INVALID_ARGUMENT"));
  await Promise.all([submitDecision(f.runner, runId, approval), submitDecision(f.runner, runId, approval)]);
  const final = await until(f.runner, runId, v => v.status === "idle" && !v.pendingInputs.length && v.messages.some(m => m.type === "turn.user" && m.message === "C"));
  assert.equal(executed, 1); assert.equal(final.pendingApprovals, undefined);
  const rows = await conversationRows(f.recordDirectory, runId), approvals = rows.filter(r => r.type === "tool.decision"), starts = rows.filter(r => r.type === "tool.start");
  assert.deepEqual(approvals.map(r => ({ callIds: r.callIds, ...decisionFields(r) })), [{ callIds: ["native-a"], decision: "approve" }]);
  assert.deepEqual(starts.map(r => r.callId), ["native-a"]);
  const transactionStart = rows.findIndex(r => r.type === "storage.beforeTransaction");
  assert.ok(rows.indexOf(approvals[0]) < rows.indexOf(starts[0]) && rows.indexOf(starts[0]) < transactionStart);
  assert.equal(model.calls[1].native.input.some(item => "role" in item && item.role === "user" && item.content === pasted), false);
  assert.deepEqual(outputs(model, 1), [{ callId: "native-a", body: { status: "completed", result: true, review: { decision: "approve" } } }]);
  const texts = final.messages.filter(m => m.type === "turn.user").map(m => m.message);
  assert.deepEqual(texts, ["A", pasted, "C"]);
  const transaction = requireRecord(rows.find((r): r is RecordOf<"storage.afterTransaction"> => r.type === "storage.afterTransaction"), "storage.afterTransaction"); assert.equal(transaction.data.outcome, "committed");
  assert.deepEqual(publishedTotals((await f.runner.listConversations())[0]).writeStats, { commits: 1 });
  const native = rows.filter(r => "callId" in r && r.callId === transaction.callId);
  assert.deepEqual(native.map(r => r.type), ["storage.beforeTransaction", "storage.beforeCommit", "storage.afterTransaction"]);
  const ledger = rows.filter((r): r is RecordOf<"ledger.request" | "ledger.response"> => r.type === "ledger.request" || r.type === "ledger.response");
  assert.equal(ledger.length, 2); assert.equal(ledger[0].data.operation, "createProcurement"); assert.equal(ledger[0].callId, ledger[1].callId);
  assert.ok(rows.indexOf(ledger[0]) > rows.indexOf(native[0]) && rows.indexOf(ledger[1]) < rows.indexOf(native[1]));
  assert.equal(requireRecord(final.messages.find(isToolResult), "tool.response").result, true);
  assert.equal(Object.hasOwn(context.clients.storage!, "createProcurement"), false);
  await assert.rejects(context.clients.storage!.read({}), code("CONTEXT_CLOSED"));
  const saved = await readFile(join(f.recordDirectory, "conversations", `${runId}.jsonl`));
  await submitDecision(f.runner, runId, approval);
  assert.deepEqual(await readFile(join(f.recordDirectory, "conversations", `${runId}.jsonl`)), saved);
  await assert.rejects(submitDecision(f.runner, runId, decide("native-a", "reject")), code("INVALID_ARGUMENT"));
  await assert.rejects(submitDecision(f.runner, runId, decide("native-a", "approve", "different full decision")), code("INVALID_ARGUMENT"));
});

test("separate write scopes across other-output boundaries are independently actionable; later decisions do not unblock an earlier scope", async t => {
  const model = modelFixture(t); const executed: string[] = [];
  const f = await conversationFixture(t, { ...writeConfiguration(t, async () => { executed.push("write"); return { status: "completed", result: false }; }) });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [call("first"), { type: "assistant.message", message: "Boundary one" }, call("second"), { type: "assistant.message", message: "Boundary two" }, call("third")] } : answer();
  const { runId } = await send(f.runner, { text: "A" });
  assert.deepEqual((await parked(f.runner, runId, 3)).pendingApprovals, ["first", "second", "third"]);
  await submitDecision(f.runner, runId, decide("third"));
  await submitDecision(f.runner, runId, decide("second", "reject", "No thanks"));
  assert.deepEqual((await snapshot(f.runner, runId)).pendingApprovals, ["first"]); assert.deepEqual(executed, []);
  await assert.rejects(submitDecision(f.runner, runId, decide("second", "approve")), code("INVALID_ARGUMENT"));
  await submitDecision(f.runner, runId, decide("first", "reject"));
  const view = await until(f.runner, runId, v => v.status === "idle");
  assert.deepEqual(executed, ["write"]);
  const results = view.messages.filter(isToolResult);
  assert.deepEqual(results.map(m => m.callId), ["first", "second", "third"]);
  assert.deepEqual(results[1].result, { code: "REJECTED", message: "The user rejected this tool call." });
  const decisions = view.messages.filter(row => row.type === "tool.decision").filter(row => row.callIds.includes("second"));
  assert.deepEqual(decisions.map(decisionFields), [{ decision: "reject", reason: "No thanks" }]);
  assert.deepEqual(outputs(model, model.calls.length - 1).filter(row => row.callId === "second"),
    [{ callId: "second", body: { ...outcomeFields(results[1]), review: { decision: "reject", reason: "No thanks" } } }]);
  assert.equal(JSON.stringify(results).includes("No thanks"), false, "reason is review metadata, not a business result");
  assert.equal(results[2].result, false);
  assert.deepEqual(publishedTotals((await f.runner.listConversations())[0]).writeStats, { commits: 0 });
  assert.deepEqual((await conversationRows(f.recordDirectory, runId)).filter(r => r.type === "tool.start").map(r => r.callId), ["third"]);
});

test("stop while parked closes unanswered writes without execution and preserves queued text", async t => {
  const model = modelFixture(t); let executed = 0;
  const f = await conversationFixture(t, { ...writeConfiguration(t, () => { executed++; return { status: "completed", result: true }; }) });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [call("parked")] } : answer();
  const { runId } = await send(f.runner, { text: "A" }); await parked(f.runner, runId);
  await send(f.runner, { runId, text: "B" }); await stop(f.runner, { runId });
  const view = await until(f.runner, runId, v => v.status === "idle" && !v.pendingInputs.length && v.messages.some(m => m.type === "turn.user" && m.message === "B"));
  assert.equal(executed, 0); assert.equal(view.pendingApprovals, undefined);
  assert.ok(view.messages.some(m => (m.type === "turn.end" && m.status === "stopped")));
  assert.ok(view.messages.some(m => m.type === "tool.response" && m.status === "skipped" && typeof m.result === "object" && m.result !== null && "code" in m.result && m.result.code === "STOPPED"));
  await assert.rejects(submitDecision(f.runner, runId, decide("parked")), code("INVALID_ARGUMENT"));
});

for (const violation of ["replacement", "extra-argument", "second-attempt"] as const) test(`approved independent method rejects ${violation} and retains its original arguments`, async t => {
  const f = await conversationFixture(t), bytes = await readFile(f.ledgerFile);
  const transactions = await storageAttempt(t, "createProcurement", newProcurement as unknown as Record<string, JsonValue>,
    { procurement: { ...newProcurement.procurement, id: "p0002" } } as unknown as Record<string, JsonValue>, violation, f.ledgerFile);
  if (violation === "second-attempt") assert.notDeepEqual(await readFile(f.ledgerFile), bytes);
  else assert.deepEqual(await readFile(f.ledgerFile), bytes);
  assert.equal(transactions, violation === "second-attempt" ? 1 : 0);
});

test("CodeInvocation never passes a writer to a module bind, even from an admitted write context", async t => {
  const model = modelFixture(t); let sawMutate = true;
  const query = sandboxTool({ storage: fixtureStorage("/private/synthetic.yaml") });
  const f = await conversationFixture(t, { ...writeConfiguration(t, async (_args, ctx) => {
    sawMutate = Object.hasOwn(ctx.clients.storage!, "applyChanges");
    assert.equal(sawMutate, false);
    assert.equal((await query.execute({ title: "Read ledger and check read-only access", code: "return await storage.read({});" }, ctx)).status, "completed");
    return { status: "completed", result: false };
  }) });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [call("code-write")] } : answer();
  const { runId } = await send(f.runner, { text: "A" }); await parked(f.runner, runId);
  await submitDecision(f.runner, runId, decide("code-write")); await until(f.runner, runId, v => v.status === "idle");
  assert.equal(sawMutate, false);
});

test("a recording fault closes new admission without interpreting an admitted Service's audit stages", async t => {
  const model = modelFixture(t), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let newRequest: (() => Promise<string>) | undefined;
  const audit = ConversationExecution.prototype.audit;
  t.mock.method(ConversationExecution.prototype, "audit", async function(this: ConversationExecution, ...args: Parameters<typeof audit>) {
    if (args[1].event === "storage.beforeCommit") {
      newRequest = () => audit.call(this, "synthetic", { event: "synthetic.request", payload: { callId: "new" } });
      entered.resolve(); await release.promise;
    }
    return Reflect.apply(audit, this, args);
  });
  const f = await conversationFixture(t, { ...writeConfiguration(t, async (args, ctx, native) => {
    const pending = native(args); await entered.promise;
    try {
      await assert.rejects(ctx.logger.info("", {}));
      assert(newRequest);
      await assert.rejects(newRequest(), code("CONTEXT_CLOSED"));
      await assert.rejects(ctx.clients.storage!.read({}), code("CONTEXT_CLOSED"));
    } finally { release.resolve(); }
    assert.equal(await pending, true);
    return { status: "completed", result: false };
  }) });
  model.reply = () => ({ status: "completed", output: [call("audit-fault", newProcurement as unknown as JsonValue)] });
  const bytes = await readFile(f.ledgerFile), { runId } = await send(f.runner, { text: "A" }); await parked(f.runner, runId);
  await submitDecision(f.runner, runId, decide("audit-fault"));
  const view = await until(f.runner, runId, v => v.status === "idle");
  assert.notDeepEqual(await readFile(f.ledgerFile), bytes);
  assert.ok(view.messages.some(m => (m.type === "turn.end" && m.status === "failed") && m.errorCode === "RECORDING_FAILED"));
  const rows = await conversationRows(f.recordDirectory, runId);
  assert.equal(rows.some(r => r.type === "storage.beforeCommit"), true);
  assert.equal(requireRecord(rows.find((r): r is RecordOf<"storage.afterTransaction"> => r.type === "storage.afterTransaction"), "storage.afterTransaction").data.outcome, "committed");
  assert.equal(model.calls.length, 1);
});

test("stop drains an admitted native write and keeps its actual boolean/outcome; fresh services close", async t => {
  const model = modelFixture(t), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(); let context!: ConversationToolContext;
  const audit = ConversationExecution.prototype.audit;
  t.mock.method(ConversationExecution.prototype, "audit", async function(this: ConversationExecution, ...args: Parameters<typeof audit>) {
    if (args[1].event === "storage.beforeCommit") { entered.resolve(); await release.promise; }
    return Reflect.apply(audit, this, args);
  });
  const f = await conversationFixture(t, { ...writeConfiguration(t, async (args, ctx, native) => { context = ctx; return { status: "completed", result: await native(args) as boolean }; }) });
  model.reply = () => ({ status: "completed", output: [call("drain", newProcurement as unknown as JsonValue)] });
  const { runId } = await send(f.runner, { text: "A" }); await parked(f.runner, runId);
  await submitDecision(f.runner, runId, decide("drain")); await entered.promise;
  await stop(f.runner, { runId }); assert.equal((await snapshot(f.runner, runId)).status, "stopping");
  await assert.rejects(context.clients.storage!.read({}), code("CONTEXT_CLOSED")); release.resolve();
  const view = await until(f.runner, runId, v => v.status === "idle");
  assert.equal(requireRecord(view.messages.find(isToolResult), "tool.response").result, true);
  const end = view.messages.at(-1); assert(end?.type === "turn.end" && end.status === "stopped");
  const rows = await conversationRows(f.recordDirectory, runId);
  assert.equal(requireRecord(rows.find((r): r is RecordOf<"storage.afterTransaction"> => r.type === "storage.afterTransaction"), "storage.afterTransaction").data.outcome, "committed");
  assert.deepEqual(publishedTotals((await f.runner.listConversations())[0]).writeStats, { commits: 1 });
  assert.ok(rows.findIndex(r => r.type === "storage.afterTransaction") < rows.findIndex(r => (r.type === "turn.end" && r.status === "stopped")));
});

test("post-write audit failure never invents a not-written outcome", async t => {
  const model = modelFixture(t), audit = ConversationExecution.prototype.audit;
  t.mock.method(ConversationExecution.prototype, "audit", async function(this: ConversationExecution, ...args: Parameters<typeof audit>) {
    if (args[1].event === "storage.afterTransaction") args[1] = { ...args[1], payload: { ...args[1].payload as object, forbidden: Infinity } };
    return Reflect.apply(audit, this, args);
  });
  const f = await conversationFixture(t, { ...writeConfiguration(t) });
  model.reply = () => ({ status: "completed", output: [call("post-fault", newProcurement as unknown as JsonValue)] });
  const bytes = await readFile(f.ledgerFile), { runId } = await send(f.runner, { text: "A" }); await parked(f.runner, runId);
  await submitDecision(f.runner, runId, decide("post-fault"));
  const view = await until(f.runner, runId, v => v.status === "idle");
  assert.notDeepEqual(await readFile(f.ledgerFile), bytes);
  assert.ok(view.messages.some(m => (m.type === "turn.end" && m.status === "failed") && m.errorCode === "RECORDING_FAILED"));
  const rows = await conversationRows(f.recordDirectory, runId);
  assert.equal(rows.some(r => r.type === "storage.afterTransaction"), false);
  assert.equal(requireRecord(rows.find((r): r is RecordOf<"storage.beforeCommit"> => r.type === "storage.beforeCommit"), "storage.beforeCommit").data.changed, true);
  assert.ok(JSON.stringify(rows).includes("committed"), "private diagnostic can retain the native committed fact");
  assert.deepEqual(publishedTotals((await f.runner.listConversations())[0]).writeStats, { commits: 0 });
});

for (const boundary of ["parked", "approval", "committed"] as const) test(`restart at ${boundary} conservatively closes old writes without replay`, async t => {
  const model = modelFixture(t); let executed = 0;
  const f = await conversationFixture(t, { ...writeConfiguration(t, async (args, _ctx, native) => { executed++; return { status: "completed", result: await native(args) as boolean }; }) });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [call("recover-write", newProcurement as unknown as JsonValue)] } : answer();
  const { runId } = await send(f.runner, { text: "A" }); await parked(f.runner, runId);
  await submitDecision(f.runner, runId, decide("recover-write")); await until(f.runner, runId, v => v.status === "idle");
  assert.equal(executed, 1);
  const rows = await conversationRows(f.recordDirectory, runId), path = join(f.recordDirectory, "conversations", `${runId}.jsonl`);
  const index = boundary === "parked" ? rows.findIndex(r => r.type === "tool.request")
    : boundary === "approval" ? rows.findIndex(r => r.type === "tool.decision")
    : rows.findIndex(r => r.type === "storage.afterTransaction");
  const prefix = rows.slice(0, index + 1);
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  await writeFile(path, recordsJsonl(prefix) + '{"partial":', { mode: 0o600 });
  const runner = createConversationRunner({ ...f.options, agent: undefined, tools: [] }), before = await readFile(path), ledgerBefore = await readFile(f.ledgerFile);
  await runner.rebuildConversationResults();
  const readonly = await snapshot(runner, runId); assert.equal(readonly.status, "running"); assert.equal(readonly.pendingApprovals, undefined);
  assert.deepEqual(await readFile(path), before); const calls = model.calls.length;
  await stop(runner, { runId });
  const recovered = await conversationRows(f.recordDirectory, runId); assert.deepEqual(recovered.slice(0, prefix.length), prefix);
  const end = recovered.at(-1); assert(end?.type === "turn.end" && end.status === "failed" && end.errorCode === "INTERRUPTED");
  const [summary] = await runner.listConversations();
  assert.equal(summary.runCount, 1);
  assert.deepEqual(publishedTotals(summary).writeStats, { commits: boundary === "committed" ? 1 : 0 });
  assert.deepEqual(requireRecord(recovered.find((r): r is RecordOf<"tool.response"> => r.type === "tool.response"), "tool.response").result, { code: "RESULT_UNAVAILABLE", message: "The tool result was not fully saved, so the outcome could not be confirmed." });
  assert.equal(executed, 1); assert.equal(model.calls.length, calls); assert.deepEqual(await readFile(f.ledgerFile), ledgerBefore);
  const saved = await readFile(path); await stop(runner, { runId }); assert.deepEqual(await readFile(path), saved);
  if (boundary === "committed" || boundary === "approval") await submitDecision(runner, runId, decide("recover-write"));
  await assert.rejects(submitDecision(runner, runId, decide("recover-write", "reject")), code("INVALID_ARGUMENT"));
});

test("approval persistence failure admits no execution or storage work", async t => {
  const model = modelFixture(t); let executed = 0;
  const f = await conversationFixture(t, { ...writeConfiguration(t, () => { executed++; return { status: "completed", result: true }; }) });
  model.reply = () => ({ status: "completed", output: [call("claim-fault")] });
  const { runId } = await send(f.runner, { text: "A" }); await parked(f.runner, runId);
  const write = io.write;
  t.mock.method(io, "write", (handle: Parameters<typeof io.write>[0], bytes: Buffer) => bytes.toString().includes('"type":"tool.decision"') ? Promise.reject(new Error("synthetic claim IO failure")) : write(handle, bytes));
  await assert.rejects(submitDecision(f.runner, runId, decide("claim-fault")), code("IO_FAILED"));
  await assert.rejects(send(f.runner, { runId, text: "closed" }), code("IO_FAILED"));
  assert.equal(executed, 0);
  assert.equal((await conversationRows(f.recordDirectory, runId)).some(r => r.type.startsWith("storage.")), false);
});

test("ordinary read context remains without applyChanges and historical missing kind is invalid data", async t => {
  const model = modelFixture(t); let sawMutate = true;
  const f = await conversationFixture(t, { tools: [{ name: "lookup", description: "Synthetic read", parameters: noArguments, resultSchema: { type: "boolean" },
    execute(_args, ctx) { sawMutate = Object.hasOwn(ctx.clients.storage!, "applyChanges"); return { status: "completed", result: false }; } }] });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [{ type: "tool.request", callId: "legacy", data: { name: "lookup", arguments: {} } }] } : answer();
  const { runId } = await send(f.runner, { text: "A" }); await until(f.runner, runId, v => v.status === "idle"); assert.equal(sawMutate, false);
  const rows = await conversationRows(f.recordDirectory, runId); assert.equal(requireRecord(rows.find((r): r is RecordOf<"tool.request"> => r.type === "tool.request"), "tool.request").kind, "read");
  Reflect.deleteProperty(requireRecord(rows.find((r): r is RecordOf<"tool.request"> => r.type === "tool.request"), "tool.request"), "kind");
  const legacy = rows;
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  await writeFile(join(f.recordDirectory, "conversations", `${runId}.jsonl`), recordsJsonl(legacy));
  const runner = createConversationRunner(f.options);
  await assert.rejects(snapshot(runner, runId), code("INVALID_DATA"));
  await assert.rejects(runner.rebuildConversationResults(), code("INVALID_DATA"));
  await assert.rejects(stop(runner, { runId }), code("INVALID_DATA"));
  assert.equal((await createStore(f.ledgerFile).read({})).procurements.length, 0);
});
