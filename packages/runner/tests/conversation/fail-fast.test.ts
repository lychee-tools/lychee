import { outcomeFields } from "./fixture-fields.ts";
import { publishedTotals } from "./fixture-summary.ts";
import { jsonObject } from "../record-view.ts";
/** Host failures stop only the exact approved proposal; skipped records never stand in for unknown execution. */
import assert from "node:assert/strict";
import test from "node:test";
import { type ConversationToolResult } from "../../index.ts";
import { ConversationExecution } from "../../conversation/execute.ts";
import { ConversationFile } from "../../conversation/files.ts";
import { receiptsClient, storageClient } from "../fixtures/services.ts";
import { code } from "../fixtures.ts";
import { answer, conversationFixture, conversationRows, isToolResult, modelFixture, noArguments, send, submitDecision, until } from "./fixtures.ts";
const ids = ["A", "B", "C", "D"];
const call = (callId: string, name = "write", args = {}) => ({ type: "tool.request" as const, callId, data: { name, arguments: args } });
const approve = (callIds: string[], decision: "approve" | "reject" = "approve") => ({ callIds, decision });
const skipped = (failedCallId: string) => ({ status: "skipped" as const, result: {
  code: "PREVIOUS_CALL_FAILED", failedCallId, message: `An earlier call in the same approved proposal (${failedCallId}) failed. This call did not run.`,
} });
for (const failureIndex of [-1, 0, 1, 3]) for (const decision of ["approve", "reject"] as const) test(`ordered approved set: failure ${failureIndex}, ${decision}`, async t => {
  const model = modelFixture(t), executed: string[] = []; let services = 0;
  const storage = storageClient.create, receipts = receiptsClient.create;
  t.mock.method(storageClient, "create", (...args: Parameters<typeof storage>) => { services++; return storage(...args); });
  t.mock.method(receiptsClient, "create", (...args: Parameters<typeof receipts>) => { services++; return receipts(...args); });
  const f = await conversationFixture(t, { tools: [{ name: "write", kind: "write", description: "Synthetic", parameters: {
    type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false,
  }, resultSchema: { type: "boolean" }, execute(args) {
    const callId = args.id as string; executed.push(callId);
    if (ids.indexOf(callId) === failureIndex) throw new TypeError("literal <failure> 😀");
    return { status: "completed", result: false };
  } }] });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: ids.map(callId => call(callId, "write", { id: callId })) } : answer();
  const { runId } = await send(f.runner, { text: "Synthetic ordered writes" });
  await until(f.runner, runId, v => !!v.pendingApprovals?.length);
  await submitDecision(f.runner, runId, approve(ids, decision));
  const final = await until(f.runner, runId, v => v.status === "idle"), results = final.messages.filter(isToolResult);
  const count = decision === "reject" ? 0 : failureIndex < 0 ? ids.length : failureIndex + 1;
  assert.deepEqual(executed, ids.slice(0, count)); assert.equal(services, 2 * count, "no service factory for skipped or rejected members");
  assert.deepEqual(results.map(m => m.callId), ids);
  for (const [index, result] of results.entries()) {
    const expected = decision === "reject" ? { status: "failed", result: { code: "REJECTED", message: "The user rejected this tool call." } }
      : index === failureIndex ? { status: "failed", result: { name: "TypeError", message: "literal <failure> 😀" } }
      : failureIndex >= 0 && index > failureIndex ? skipped(ids[failureIndex]) : { status: "completed", result: false };
    assert.deepEqual(outcomeFields(result), expected);
  }
  const outputs = model.calls[1].native.input.filter(item => item.type === "function_call_output");
  assert.deepEqual(outputs.map(item => {
    assert(typeof item.output === "string");
    return [item.call_id, JSON.parse(item.output)];
  }), results.map(row => [row.callId, { ...outcomeFields(row), review: { decision } }]));
  const rows = await conversationRows(f.recordDirectory, runId);
  assert.deepEqual(rows.filter(row => row.type === "tool.start").map(row => row.callId), ids.slice(0, count));
  assert.deepEqual(publishedTotals((await f.runner.listConversations())[0]).writeStats, { commits: 0 });
  assert.equal(model.calls.length, 2); await submitDecision(f.runner, runId, approve(ids, decision)); assert.equal(executed.length, count);
});

test("single-member failure and a skipped batch remain resumable only through fresh native calls and approval", async t => {
  const model = modelFixture(t), executed: string[] = [];
  const f = await conversationFixture(t, { ledgerFile: undefined, tools: [{ name: "write", kind: "write", description: "Synthetic", parameters: {
    type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false,
  }, resultSchema: { type: "boolean" }, execute(args) {
    const callId = args.id as string; executed.push(callId);
    if (callId !== "fresh") throw new Error("Synthetic failed attempt");
    return { status: "completed", result: false };
  } }] });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [call("single", "write", { id: "single" })] }
    : model.calls.length === 2 ? { status: "completed", output: [call("A", "write", { id: "A" }), call("B", "write", { id: "B" })] }
    : model.calls.length === 3 ? { status: "completed", output: [call("fresh", "write", { id: "fresh" })] } : answer();
  const { runId } = await send(f.runner, { text: "Synthetic fresh-call continuation" });
  await until(f.runner, runId, v => !!v.pendingApprovals?.includes("single")); await submitDecision(f.runner, runId, approve(["single"]));
  await until(f.runner, runId, v => !!v.pendingApprovals?.includes("A")); await submitDecision(f.runner, runId, approve(["A", "B"]));
  const parked = await until(f.runner, runId, v => !!v.pendingApprovals?.includes("fresh"));
  assert.deepEqual(parked.messages.filter(isToolResult).map(r => r.status), ["failed", "failed", "skipped"]);
  await submitDecision(f.runner, runId, approve(["A", "B"])); assert.deepEqual(executed, ["single", "A"], "old ACK does not authorize fresh or skipped calls");
  await submitDecision(f.runner, runId, approve(["fresh"])); const final = await until(f.runner, runId, v => v.status === "idle");
  assert.deepEqual(executed, ["single", "A", "fresh"]); assert.deepEqual(outcomeFields(final.messages.filter(isToolResult).at(-1)!), { status: "completed", result: false });
  assert.equal(model.calls.length, 4);
});

for (const boundary of ["read", "message", "invalid"] as const) test(`failure does not skip past ${boundary} boundary; nested business statuses never schedule`, async t => {
  const model = modelFixture(t), executed: string[] = [];
  const f = await conversationFixture(t, { ledgerFile: undefined, tools: [
    { name: "write", kind: "write", description: "Synthetic", parameters: noArguments, resultSchema: {}, execute(): ConversationToolResult {
      executed.push("write"); return executed.length === 1 ? { status: "failed", result: { name: "Error", message: "confirmed" } }
        : { status: "completed", result: { status: "failed", result: { status: "skipped" }, code: "RESULT_UNAVAILABLE" } };
    } },
    { name: "read", kind: "read", description: "Synthetic", parameters: noArguments, resultSchema: {}, execute() { executed.push("read"); return { status: "failed", result: false }; } },
  ] });
  const middle = boundary === "read" ? call("R", "read") : boundary === "message" ? { type: "assistant.message" as const, message: "Boundary" } : call("bad", "write", { extra: true });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [call("A"), call("B"), middle, call("C"), call("D")] } : answer();
  const { runId } = await send(f.runner, { text: "Synthetic boundary" }); await until(f.runner, runId, v => v.pendingApprovals?.length === 2);
  await submitDecision(f.runner, runId, approve(["C", "D"])); await submitDecision(f.runner, runId, approve(["A", "B"]));
  const final = await until(f.runner, runId, v => v.status === "idle"), results = final.messages.filter(isToolResult);
  assert.deepEqual(executed, boundary === "read" ? ["write", "read", "write", "write"] : ["write", "write", "write"]);
  assert.equal(results.find(r => r.callId === "B")!.status, "skipped");
  assert.equal(results.find(r => r.callId === "C")!.status, "completed"); assert.equal(results.find(r => r.callId === "D")!.status, "completed");
  if (boundary === "invalid") assert.equal(results.find(r => r.callId === "bad")!.status, "failed");
});

for (const result of [skipped("earlier"), { status: "completed", result: "not boolean" }, { status: "failed" }] as const)
  test(`untrusted/invalid tool outcome closes run conservatively without skips: ${JSON.stringify(result)}`, async t => {
    const model = modelFixture(t); let executed = 0;
    const f = await conversationFixture(t, { ledgerFile: undefined, tools: [{ name: "write", kind: "write", description: "Synthetic", parameters: noArguments,
      resultSchema: { type: "boolean" }, execute() { executed++; return result as never; } }] });
    model.reply = () => ({ status: "completed", output: [call("A"), call("B")] });
    const { runId } = await send(f.runner, { text: "Synthetic invalid result" }); await until(f.runner, runId, v => !!v.pendingApprovals?.length);
    await submitDecision(f.runner, runId, approve(["A", "B"])); const final = await until(f.runner, runId, v => v.status === "idle");
    assert.equal(executed, 1); assert.ok(final.messages.filter(isToolResult).every(r => r.status === "failed"));
    assert.ok(final.messages.some(r => (r.type === "turn.end" && r.status === "failed") && r.errorCode === "TOOL_FAILED"));
  });

for (const fault of ["stop", "ownership", "recording"] as const) test(`${fault} between saved failure and skip preserves failure and never starts B`, async t => {
  const model = modelFixture(t); let executed = 0;
  const f = await conversationFixture(t, { ledgerFile: undefined, tools: [{ name: "write", kind: "write", description: "Synthetic", parameters: noArguments,
    resultSchema: {}, execute() { executed++; throw new Error("real failure"); } }] });
  let stopExecution: () => Promise<void>;
  const audit = ConversationExecution.prototype.audit;
  t.mock.method(ConversationExecution.prototype, "audit", function(this: ConversationExecution, ...args: Parameters<typeof audit>) {
    stopExecution = () => this.stop(); return Reflect.apply(audit, this, args);
  });
  const append = ConversationFile.prototype.append, gate = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  t.mock.method(ConversationFile.prototype, "append", async function(this: ConversationFile, ...args: Parameters<typeof append>) {
    const rows = await Reflect.apply(append, this, args);
    if (rows.some(r => r.type === "tool.response" && r.callId === "A")) {
      // Already inside the file queue: accept stop durably before allowing policy to resume.
      if (fault === "stop") await stopExecution();
      gate.resolve(); await release.promise;
    }
    return rows;
  });
  model.reply = () => ({ status: "completed", output: [call("A"), call("B")] });
  const { runId } = await send(f.runner, { text: "Synthetic closing race" }); await until(f.runner, runId, v => !!v.pendingApprovals?.length);
  await submitDecision(f.runner, runId, approve(["A", "B"])); await gate.promise;
  if (fault === "stop") {
    release.resolve();
    const final = await until(f.runner, runId, v => v.status === "idle");
    assert.deepEqual(final.messages.filter(isToolResult).map(r => outcomeFields(r)), [{ status: "failed", result: { name: "Error", message: "real failure" } },
      { status: "skipped", result: { code: "STOPPED", message: "This turn did not produce a confirmed tool result." } }]);
  } else {
    const warning = Promise.withResolvers<void>(); t.mock.method(process, "emitWarning", () => warning.resolve());
    if (fault === "ownership") t.mock.method(ConversationFile.prototype, "check", async () => { throw new Error("Synthetic ownership loss"); });
    else t.mock.method(ConversationFile.prototype, "append", function(this: ConversationFile, ...args: Parameters<typeof append>) {
      if (args[0].some(r => r.type === "tool.response" && r.status === "skipped")) throw this.fail(new Error("Synthetic skip write failure"));
      return Reflect.apply(append, this, args);
    });
    release.resolve(); await warning.promise;
    const rows = await conversationRows(f.recordDirectory, runId), last = rows.at(-1);
    assert(last?.type === "tool.response" && last.callId === "A" && last.status === "failed");
    assert.deepEqual(jsonObject(last.result), { name: "Error", message: "real failure" });
    await assert.rejects(submitDecision(f.runner, runId, approve(["A", "B"])), code("IO_FAILED"));
  }
  assert.equal(executed, 1); assert.equal(model.calls.length, 1);
});
