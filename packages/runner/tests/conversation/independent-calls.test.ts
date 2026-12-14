import { parametersFixture } from "./operation-fixtures.ts";
import { fixtureAgent, operation } from "./operation-fixtures.ts";
import { storageConversation } from "./storage-tools.ts";
import { outcomeFields } from "./fixture-fields.ts";
import { recordsJsonl } from "../record-view.ts";
import { jsonObject } from "../record-view.ts";
import type { ConversationRecordOf as RecordOf } from "../record-view.ts";
/** Independent execution, live authority and conservative recovery; no durable tool-progress event. */
import assert from "node:assert/strict";
import fs, { readFile, realpath, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { hangGuardMs } from "../hang-guard.ts";
import type { ScenarioOutput } from "../fixtures/chat-translation.ts";
import { createStore } from "../fixtures/storage.ts";

import { ConversationExecution } from "../../conversation/execute.ts";
import { ConversationFile } from "../../conversation/files.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { code } from "../fixtures.ts";
import { type ConversationToolContext, answer, conversationFixture, conversationRows, createConversationRunner, modelFixture, send, submitDecision, stop, until, isToolResult, noArguments } from "./fixtures.ts";
const renamedStats = (entry: import("../../index.ts").ConversationSummary) =>
  (entry.latestResult?.summary.renamed as { writeStats?: { commits: number } } | undefined)?.writeStats ?? { commits: 0 };
const a = "call_a-fc_a", b = "call_b-fc_b";
const output: ScenarioOutput[] = [
  { type: "tool.request", callId: a, data: { name: "renamed_applyChanges", arguments: { changes: [{ type: "set_procurement_area", procurement_id: "p0001", area: "SAVED_A" }] } } },
  { type: "tool.request", callId: b, data: { name: "renamed_applyChanges", arguments: { changes: [{ type: "set_procurement_title", procurement_id: "p0001", title: "Changed title" }] } } },
];
const approval = { callIds: [a, b], decision: "approve" as const };
async function setup(t: Parameters<typeof conversationFixture>[0], onBind?: () => void) {
  const f = await conversationFixture(t);
  await createStore(f.ledgerFile).applyChanges({ changes: [{ type: "create_procurement", procurement: { id: "p0001", area: "Synthetic", title: "Base",  item_ids: [], pending_items: [] } }] });
  const composition = storageConversation(t, "applyChanges", { bind: onBind }, "renamed");
  const options = { ...f.options, ...composition }, runner = createConversationRunner(options);
  return { ...f, options, runner };
}
test("different resources, parameters and result types share approval; failure skips only that proposal's untouched members", async t => {
  const model = modelFixture(t), order: string[] = []; let binds = 0;
  const labels = { value: "before", rename(args: { label: string }) { assert.equal(this, labels); order.push(args.label); this.value = args.label; return this.value; } };
  const totals = { fail(args: { count: number }) { assert.equal(this, totals); order.push(`failed:${args.count}`); throw new TypeError("Synthetic business failure"); },
    report(args: { count: number }) { assert.equal(this, totals); order.push(`count:${args.count}`); return { count: args.count }; } };
  const label = parametersFixture({ type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false });
  const count = parametersFixture({ type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false });
  const services = {
    labelsAlias: { description: "Synthetic label", operations: { rename: operation("write", "Rename", label, { type: "string" }) },
      async createClient() { return { rename(input: {label: string}) { binds++; return labels.rename(input); }, async [Symbol.asyncDispose]() {} }; } },
    totalsAlias: { description: "Synthetic totals", operations: { fail: operation("write", "Fail", count, { type: "number" }), report: operation("write", "Report", count, { type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false }) },
      async createClient() { return { fail(input: {count: number}) { binds++; return totals.fail(input); }, report(input: {count: number}) { binds++; return totals.report(input); }, async [Symbol.asyncDispose]() {} }; } },
  };
  const f = await conversationFixture(t, { ledgerFile: undefined, agent: fixtureAgent(["labelsAlias", "totalsAlias"]), configureServices: () => services,
    tools: [{ name: "read", description: "Synthetic", parameters: noArguments,
    resultSchema: { type: "string" }, execute() { order.push("read"); return { status: "completed", result: labels.value }; } }] });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [
    { type: "tool.request", callId: a, data: { name: "labelsAlias_rename", arguments: { label: "saved" } } },
    { type: "tool.request", callId: b, data: { name: "totalsAlias_fail", arguments: { count: 7 } } },
    { type: "tool.request", callId: "call_c-fc_c", data: { name: "totalsAlias_report", arguments: { count: 8 } } },
    { type: "tool.request", callId: "call_r-fc_r", data: { name: "read", arguments: {} } },
    { type: "tool.request", callId: "call_d-fc_d", data: { name: "labelsAlias_rename", arguments: { label: "later" } } },
  ] } : answer();
  const { runId } = await send(f.runner, { text: "Synthetic independent resources" }); await until(f.runner, runId, v => v.pendingApprovals?.length === 2);
  assert.equal(binds, 0); assert.deepEqual(order, []);
  for (const callIds of [[a], [b], [b, a, "call_c-fc_c"], [a, b, "call_c-fc_c", "call_d-fc_d"]]) await assert.rejects(submitDecision(f.runner, runId, { ...approval, callIds }), code("INVALID_ARGUMENT"));
  await submitDecision(f.runner, runId, { ...approval, callIds: ["call_d-fc_d"] }); assert.deepEqual(order, []);
  await submitDecision(f.runner, runId, { ...approval, callIds: [a, b, "call_c-fc_c"] });
  const final = await until(f.runner, runId, v => v.status === "idle");
  assert.deepEqual(order, ["saved", "failed:7", "read", "later"]); assert.equal(binds, 3);
  assert.deepEqual(final.messages.filter(isToolResult).map(m => outcomeFields(m)), [
    { status: "completed", result: "saved" }, { status: "failed", result: { name: "TypeError", message: "Synthetic business failure" } },
    { status: "skipped", result: { code: "PREVIOUS_CALL_FAILED", failedCallId: b, message: `An earlier call in the same approved proposal (${b}) failed. This call did not run.` } }, { status: "completed", result: "saved" }, { status: "completed", result: "later" },
  ]);
  const rows = await conversationRows(f.recordDirectory, runId);
  assert.deepEqual(rows.filter(r => r.type === "tool.start").map(r => r.callId), [a, b, "call_r-fc_r", "call_d-fc_d"]);
});
test("stop drains admitted A, preserves its committed fixture state and never binds B despite its existing approval", async t => {
  let binds = 0;
  const model = modelFixture(t), f = await setup(t, () => { binds++; }), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve()); const audit = ConversationExecution.prototype.audit;
  t.mock.method(ConversationExecution.prototype, "audit", async function(this: ConversationExecution, ...args: Parameters<typeof audit>) {
    if (args[1].event === "storage.beforeCommit") { entered.resolve(); await release.promise; }
    return Reflect.apply(audit, this, args);
  });
  model.reply = () => ({ status: "completed", output });
  const { runId } = await send(f.runner, { text: "Synthetic stop" }); await until(f.runner, runId, v => !!v.pendingApprovals?.length);
  await submitDecision(f.runner, runId, approval); await entered.promise; await stop(f.runner, { runId }); release.resolve();
  const final = await until(f.runner, runId, v => v.status === "idle"), results = final.messages.filter(isToolResult);
  assert.deepEqual(outcomeFields(results[0]), { status: "completed", result: true }); assert.equal((results[1].result as { code: string }).code, "STOPPED"); assert.equal(binds, 1);
  const saved = await createStore(f.ledgerFile).read({}); assert.equal(saved.procurements[0].area, "SAVED_A"); assert.equal(saved.procurements[0].title, "Base");
  assert.deepEqual(renamedStats((await f.runner.listConversations())[0]), { commits: 1 });
});
for (const boundary of ["request", "approval", "commit-A", "result-A", "commit-B"] as const)
  test(`restart after ${boundary} never replays requests, even when effects exist without final results`, async t => {
    const model = modelFixture(t), f = await setup(t);
    model.reply = () => model.calls.length === 1 ? { status: "completed", output } : answer();
    const { runId } = await send(f.runner, { text: "Synthetic recovery" }); await until(f.runner, runId, v => !!v.pendingApprovals?.length);
    await submitDecision(f.runner, runId, approval); await until(f.runner, runId, v => v.status === "idle");
    const rows = await conversationRows(f.recordDirectory, runId), index = boundary === "request" ? rows.findIndex(r => r.type === "tool.request")
      : boundary === "approval" ? rows.findIndex(r => r.type === "tool.decision") : boundary === "result-A" ? rows.findIndex(r => r.type === "tool.response")
      : rows.indexOf(rows.filter((r): r is RecordOf<"storage.afterTransaction"> => r.type === "storage.afterTransaction")[boundary === "commit-B" ? 1 : 0]);
    const prefix = rows.slice(0, index + 1), file = join(f.recordDirectory, "conversations", `${runId}.jsonl`), bytes = await readFile(f.ledgerFile), calls = model.calls.length;
    await conversationTesting.releaseOwner(await realpath(f.recordDirectory)); await writeFile(file, recordsJsonl(prefix) + '{"partial":');
    const reader = createConversationRunner({ ...f.options, tools: [] }); await reader.rebuildConversationResults(); await stop(reader, { runId });
    const recovered = await conversationRows(f.recordDirectory, runId); assert.deepEqual(recovered.slice(0, prefix.length), prefix); assert.equal(model.calls.length, calls); assert.deepEqual(await readFile(f.ledgerFile), bytes);
    assert(!recovered.slice(prefix.length).some(r => ["tool.request", "tool.decision", "tool.start"].includes(r.type)));
    const results = recovered.filter(r => r.type === "tool.response");
    assert.deepEqual(results.map(r => r.callId), boundary === "request" ? [a] : [a, b]);
    for (const result of results) {
      if (result.callId === a && (boundary === "result-A" || boundary === "commit-B")) {
        assert.deepEqual(outcomeFields(result), { status: "completed", result: true });
      } else {
        assert.equal(result.status, "failed");
        assert.equal(jsonObject(result.result).code, "RESULT_UNAVAILABLE");
      }
    }
    const end = recovered.at(-1);
    assert(end?.type === "turn.end" && end.status === "failed");
    assert.equal(end.errorCode, "INTERRUPTED");
    assert.deepEqual(renamedStats((await reader.listConversations())[0]), { commits: prefix.filter((r): r is RecordOf<"storage.afterTransaction"> => r.type === "storage.afterTransaction" && r.data.outcome === "committed").length });
    const stable = await readFile(file); await stop(reader, { runId }); assert.deepEqual(await readFile(file), stable);
  });
test("uncertain A is not retried; B is skipped without its own binding or transaction", async t => {
  const model = modelFixture(t), f = await setup(t), native = fs.rename, target = await realpath(f.ledgerFile); let attempts = 0;
  const replacement = t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => { await native(...args); if (String(args[1]) === target && ++attempts === 1) throw new Error("Synthetic lost acknowledgement"); });
  syncBuiltinESMExports(); t.after(() => { replacement.mock.restore(); syncBuiltinESMExports(); });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output } : answer();
  const { runId } = await send(f.runner, { text: "Synthetic uncertainty" }); await until(f.runner, runId, v => !!v.pendingApprovals?.length);
  await submitDecision(f.runner, runId, approval); const final = await until(f.runner, runId, v => v.status === "idle"), results = final.messages.filter(isToolResult);
  assert.equal(attempts, 1); assert.equal(results[0].status, "failed"); assert.equal((results[0].result as { name: string }).name, "FixtureWriteError");
  assert.equal(results[1].status, "skipped");
  const rows = await conversationRows(f.recordDirectory, runId);
  assert.deepEqual(rows.filter((r): r is RecordOf<"storage.afterTransaction"> => r.type === "storage.afterTransaction").map(r => r.data.outcome), ["uncertain"]);
  const saved = await createStore(f.ledgerFile).read({}); assert.equal(saved.procurements[0].area, "SAVED_A"); assert.equal(saved.procurements[0].title, "Base");
  assert.deepEqual(renamedStats((await f.runner.listConversations())[0]), { commits: 0 });
});
test("post-commit recording failure keeps native committed facts and blocks B's binding", async t => {
  let binds = 0;
  const model = modelFixture(t), f = await setup(t, () => { binds++; }), audit = ConversationExecution.prototype.audit;
  t.mock.method(ConversationExecution.prototype, "audit", async function(this: ConversationExecution, ...args: Parameters<typeof audit>) {
    if (args[1].event === "storage.afterTransaction") args[1] = { ...args[1], payload: { ...args[1].payload as object, invalid: Infinity } };
    return Reflect.apply(audit, this, args);
  }); model.reply = () => ({ status: "completed", output });
  const { runId } = await send(f.runner, { text: "Synthetic recording fault" }); await until(f.runner, runId, v => !!v.pendingApprovals?.length);
  await submitDecision(f.runner, runId, approval); const final = await until(f.runner, runId, v => v.status === "idle"), rows = await conversationRows(f.recordDirectory, runId);
  const saved = await createStore(f.ledgerFile).read({}); assert.equal(saved.procurements[0].area, "SAVED_A"); assert.equal(saved.procurements[0].title, "Base"); assert.equal(binds, 1);
  assert(final.messages.some(m => (m.type === "turn.end" && m.status === "failed") && m.errorCode === "RECORDING_FAILED")); assert.match(JSON.stringify(rows.filter((r): r is RecordOf<"runner.log"> => r.type === "runner.log" && r.level === "error")), /committed/);
});
test("unknown old effects are read back on new input; a fresh proposal needs fresh approval and old approval cannot resume it", async t => {
  let binds = 0, reads = 0;
  const model = modelFixture(t), f = await setup(t, () => { binds++; });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output } : answer();
  const { runId } = await send(f.runner, { text: "Original" }); await until(f.runner, runId, v => !!v.pendingApprovals?.length);
  await submitDecision(f.runner, runId, approval); await until(f.runner, runId, v => v.status === "idle");
  const rows = await conversationRows(f.recordDirectory, runId), prefix = rows.slice(0, rows.findIndex(r => r.type === "storage.afterTransaction") + 1);
  const file = join(f.recordDirectory, "conversations", `${runId}.jsonl`), bytes = await readFile(f.ledgerFile), calls = model.calls.length;
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory)); await writeFile(file, recordsJsonl(prefix));
  const readProbe = { name: "verify", description: "Synthetic read", kind: "read" as const, parameters: noArguments, resultSchema: {}, async execute(_args: unknown, ctx: ConversationToolContext) {
    reads++; const data = await (Reflect.get(ctx.clients, "renamed") as Pick<import("../fixtures/storage.ts").Store, "read">).read({}); return { status: "completed" as const, result: { note: data.procurements[0].area, title: data.procurements[0].title } };
  } };
  const reader = createConversationRunner({ ...f.options, tools: [...f.options.tools, readProbe] }); await reader.rebuildConversationResults(); await stop(reader, { runId });
  assert.equal(model.calls.length, calls); assert.equal(binds, 2); assert.deepEqual(await readFile(f.ledgerFile), bytes);
  model.reply = ({ native }) => {
    const user = native.input.flatMap(item => "role" in item && item.role === "user" ? [item.content] : []).at(-1);
    const callId = user === "Verify satisfied" ? "verify-satisfied" : "verify-new";
    const hasResult = (callId: string) => native.input.some(item => item.type === "function_call_output" && item.call_id === callId);
    if (!hasResult(callId)) return { status: "completed", output: [{ type: "tool.request", callId, data: { name: "verify", arguments: {} } }] };
    if (user === "Verify satisfied" || hasResult("fresh-proposal")) return answer("Current facts checked; old effects are not blindly repeated.");
    return { status: "completed", output: [{ type: "tool.request", callId: "fresh-proposal", data: { name: "renamed_applyChanges", arguments: { changes: [{ type: "set_procurement_area", procurement_id: "p0001", area: "RECONCILED" }] } } }] };
  };
  await send(reader, { runId, text: "Verify satisfied" }); await until(reader, runId, v => v.status === "idle");
  assert.equal(reads, 1); assert.equal(binds, 2); assert.deepEqual(await readFile(f.ledgerFile), bytes);
  await send(reader, { runId, text: "Verify new goal" }); await until(reader, runId, v => v.pendingApprovals?.includes("fresh-proposal") === true);
  assert.equal(reads, 2); assert.equal(binds, 2); await submitDecision(reader, runId, approval);
  assert.equal(binds, 2); assert.deepEqual(await readFile(f.ledgerFile), bytes);
  await submitDecision(reader, runId, { callIds: ["fresh-proposal"], decision: "approve" });
  await until(reader, runId, v => v.status === "idle"); assert.equal(binds, 3);
  assert.equal((await createStore(f.ledgerFile).read({})).procurements[0].area, "RECONCILED");
});
test("owner/file identity is checked again after approval and before any module binding; a failed check quarantines the execution", async t => {
  const model = modelFixture(t); let binds = 0;
  const f = await setup(t, () => { binds++; }), bytes = await readFile(f.ledgerFile);
  model.reply = () => ({ status: "completed", output });
  const { runId } = await send(f.runner, { text: "Synthetic ownership boundary" }); await until(f.runner, runId, v => !!v.pendingApprovals?.length);
  const check = ConversationFile.prototype.check, failed = Promise.withResolvers<void>();
  t.mock.method(ConversationFile.prototype, "check", async function(this: ConversationFile) {
    if (this.state.decisionsByCallId.size) throw new Error("Synthetic owner/file identity loss before live scope");
    return Reflect.apply(check, this, []);
  });
  t.mock.method(process, "emitWarning", (_message: unknown, options: { code?: string }) => { if (options.code === "RUNNER_CONVERSATION_RECORDING") failed.resolve(); });
  await submitDecision(f.runner, runId, approval);
  await Promise.race([failed.promise, new Promise<never>((_resolve, reject) => { const timer = setTimeout(() => reject(new Error("Missing quarantine warning")), hangGuardMs); timer.unref(); })]);
  assert.equal(binds, 0); assert.deepEqual(await readFile(f.ledgerFile), bytes); assert.equal(model.calls.length, 1);
  const rows = await conversationRows(f.recordDirectory, runId); assert.equal(rows.at(-1)?.type, "tool.decision");
  assert(!rows.some(r => r.type.startsWith("storage.") || r.type.startsWith("ledger.") || r.type === "tool.start"));
  await assert.rejects(submitDecision(f.runner, runId, approval), code("IO_FAILED"));
});
