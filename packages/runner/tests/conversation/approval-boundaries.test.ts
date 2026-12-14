import { decisionFields } from "./fixture-fields.ts";
import { recordsJsonl } from "../record-view.ts";
import type { ConversationRecordOf as RecordOf } from "../record-view.ts";
import { type ConversationToolContext, createConversationRunner, getSummary, send, submitDecision, stop } from "./fixtures.ts";
/** Server policy, persisted stream and registration boundaries; no real materials. */
import assert from "node:assert/strict";
import { readFile, realpath, writeFile, rename, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ToolDecision } from "../../index.ts";
import { io } from "../../store/files.ts";
import test from "node:test";

import { createJobRunner } from "../../index.ts";
import { captureTools } from "../../conversation/tools.ts";
import { checkFixtureRecord as checkRunRecord } from "../record-check.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { code, configuration, prefixRecords } from "../fixtures.ts";
import { answer, conversationFixture, conversationRows, modelFixture, noArguments, snapshot, until } from "./fixtures.ts";

import { observeManaged } from "./storage-tools.ts";
import { fixtureAgent, operation } from "./operation-fixtures.ts";

function writer(onCreate: () => void = () => {}) {
  return { agent: fixtureAgent(["storage"]), configureServices: () => ({ storage: {
    description: "Synthetic writer", operations: { applyChanges: operation("write", "Synthetic", noArguments, { type: "boolean" }) },
    async createClient() { onCreate(); return { applyChanges() { return false; }, async [Symbol.asyncDispose]() {} }; },
  } }) };
}
const approval = { callIds: ["native"], decision: "approve" as const };
test("factory bind is deferred until durable approval/claim, not while displaying a pending request", async t => {
  const model = modelFixture(t); let bindings = 0;
  const composition = writer(() => { bindings++; });
  const f = await conversationFixture(t, composition);
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [{ type: "tool.request", callId: "native", data: { name: "storage_applyChanges", arguments: {} } }] } : answer();
  const { runId } = await send(f.runner, { text: "A" });
  await until(f.runner, runId, v => v.pendingApprovals?.includes("native") === true);
  assert.equal(bindings, 0);
  const observed = createConversationRunner(f.options); assert.equal((await snapshot(observed, runId)).pendingApprovals, undefined);
  await submitDecision(f.runner, runId, approval); await until(f.runner, runId, v => v.status === "idle");
  assert.equal(bindings, 1);
});

test("approval capture rejects root/nested proxies, revoked proxies and getters with zero traps before IO", async t => {
  const model = modelFixture(t), f = await conversationFixture(t); let traps = 0, ioCalls = 0;
  const trap = (): never => { traps++; throw new Error("caller callback must not execute"); };
  const hostile = (value: object) => new Proxy(value, { getPrototypeOf: trap, ownKeys: trap, getOwnPropertyDescriptor: trap, get: trap, has: trap });
  const revoked = (value: object) => { const handle = Proxy.revocable(value, {}); handle.revoke(); return handle.proxy; };
  const handle = await f.runner.createConversation();
  const invalid: unknown[] = [
    hostile(approval), revoked(approval),
    { ...approval, callIds: hostile(approval.callIds) }, { ...approval, callIds: revoked(approval.callIds) },
    { ...approval, callId: hostile({}) },
    Object.defineProperty({ ...approval }, "decision", { enumerable: true, get: trap }),
    { ...approval, reason: Object.defineProperty({}, "nested", { enumerable: true, get: trap }) },
    Object.defineProperty({ ...approval }, "extra", { value: true }),
    { ...approval, [Symbol("extra")]: true }, { ...approval, type: "tool.decision" }, { approval }, { ...approval, text: "mixed" },
  ];
  const mocks = (Object.keys(io) as (keyof typeof io)[]).map(name => t.mock.method(io, name, () => {
    ioCalls++; throw new Error("invalid approval must reject before filesystem IO");
  }));
  try {
    for (const value of invalid) await assert.rejects(handle.decide(value as never), code("INVALID_ARGUMENT"));
    await assert.rejects(Reflect.apply(handle.decide, handle, []), code("INVALID_ARGUMENT"));
    await assert.rejects(Reflect.apply(handle.decide, handle, [approval, {}]), code("INVALID_ARGUMENT"));
    for (const value of [approval, { approval }, { text: "mixed", ...approval }]) {
      await assert.rejects(handle.sendMessage(value as never), code("INVALID_ARGUMENT"));
    }
    assert.equal(traps, 0); assert.equal(ioCalls, 0); assert.equal(model.calls.length, 0);
  } finally { for (const mock of mocks) mock.mock.restore(); }
});

for (const representation of ["plain", "null-prototype", "frozen"] as const)
  test(`Node pre-capture preserves canonical valid ${representation} approvals and exact idempotency`, async t => {
    const model = modelFixture(t); let bindings = 0;
    const composition = writer(() => { bindings++; });
    const f = await conversationFixture(t, composition);
    model.reply = () => model.calls.length === 1 ? { status: "completed", output: [{ type: "tool.request", callId: "native", data: { name: "storage_applyChanges", arguments: {} } }] } : answer();
    const { runId } = await send(f.runner, { text: "A" }); await until(f.runner, runId, v => !!v.pendingApprovals?.length);
    const data:ToolDecision={...approval,reason:representation==="plain"?"":"User approved"};
    const captured: ToolDecision = representation === "null-prototype" ? Object.assign(Object.create(null), data)
      : representation === "frozen" ? Object.freeze({ ...data }) : data;
    const canonical = decisionFields(captured);
    assert.deepEqual(await submitDecision(f.runner, runId, captured), { runId });
    await until(f.runner, runId, v => v.status === "idle");
    const path = join(f.recordDirectory, "conversations", `${runId}.jsonl`), saved = await readFile(path);
    assert.deepEqual(await submitDecision(f.runner, runId, captured), { runId });
    assert.deepEqual(await readFile(path), saved); assert.equal(bindings, 1);
    const decisions = (await conversationRows(f.recordDirectory, runId)).filter((r): r is RecordOf<"tool.decision"> => r.type==="tool.decision");
    assert.equal(decisions.length, 1); assert.deepEqual(decisionFields(decisions[0]), canonical);
    await assert.rejects(submitDecision(f.runner, runId, {...data,decision:"reject"}), code("INVALID_ARGUMENT"));
  });

test("kind capture preserves zero proxy/getter traps and sends only the authoritative declaration to the model", () => {
  let traps = 0;
  const tool = { name: "tool", description: "Synthetic", parameters: noArguments, resultSchema: {}, execute: () => ({ status: "completed" as const, result: null }) };
  for (const kind of [null, "invalid", undefined, true]) assert.throws(() => captureTools([{ ...tool, kind }]), code("INVALID_ARGUMENT"));
  assert.throws(() => captureTools([Object.defineProperty({ ...tool }, "kind", { enumerable: true, get() { traps++; return "write"; } })]), code("INVALID_ARGUMENT"));
  assert.throws(() => captureTools([new Proxy({ ...tool, kind: "write" }, { ownKeys() { traps++; return []; } })]), code("INVALID_ARGUMENT"));
  assert.equal(traps, 0);
  for (const kind of ["read", "write"] as const) {
    const source = { ...tool, kind }, captured = captureTools([source]); source.kind = kind === "read" ? "write" : "read";
    assert.equal(captured.tools[0].kind, kind);
    assert.deepEqual(Object.keys(captured.declarations[0]).sort(), ["description", "name", "parameters", "type"]);
    assert.equal(captured.declarations[0].type, "function"); assert.equal(captured.declarations[0].strict, undefined);
  }
  assert.equal(captureTools([tool]).tools[0].kind, "read");
});

for (const corruption of ["result-without-approval", "duplicate-result", "conflicting-approval", "approval-extra-text", "approval-reference"] as const)
  test(`persisted write lifecycle rejects ${corruption}`, async t => {
    const model = modelFixture(t), composition = writer();
    const f = await conversationFixture(t, composition);
    model.reply = () => model.calls.length === 1 ? { status: "completed", output: [{ type: "tool.request", callId: "native", data: { name: "storage_applyChanges", arguments: {} } }] } : answer();
    const { runId } = await send(f.runner, { text: "A" }); await until(f.runner, runId, v => !!v.pendingApprovals?.length);
    await submitDecision(f.runner, runId, approval); await until(f.runner, runId, v => v.status === "idle");
    const rows = await conversationRows(f.recordDirectory, runId), result = rows.findIndex(r => r.type === "tool.response"), decision = rows.findIndex(r => r.type==="tool.decision");
    const prefix = rows.slice(0, result + 1);
    if (corruption === "result-without-approval") prefix.splice(decision, 1);
    if (corruption === "duplicate-result") prefix.push(structuredClone(prefix.at(-1)!));
    if (corruption === "conflicting-approval") {
      const conflict=structuredClone(rows[decision]);assert(conflict.type==="tool.decision");
      conflict.decision="reject";prefix.splice(result,0,conflict);
    }
    if (corruption === "approval-extra-text") Object.assign(prefix[decision], { message: "ordinary text is not a structured approval" });
    if (corruption==="approval-reference")Object.assign(prefix[decision],{turnSequence:100});
    const resequenced = prefix.map((r, i) => ({ ...r, sequence: i + 1 }));
    await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
    const path = join(f.recordDirectory, "conversations", `${runId}.jsonl`); await writeFile(path, recordsJsonl(resequenced));
    const saved = await readFile(path), runner = createConversationRunner(f.options);
    await assert.rejects(runner.rebuildConversationResults(), code("INVALID_DATA"));
    await assert.rejects(snapshot(runner, runId), code("INVALID_DATA"));
    await assert.rejects(stop(runner, { runId }), code("INVALID_DATA"));
    assert.deepEqual(await readFile(path), saved);
  });

for (const detection of ["repeat-approval", "snapshot", "list", "get-summary"] as const)
  test(`${detection} after replacement keeps readers independent and execution quarantine expires parked approval admission`, async t => {
    const model = modelFixture(t); let context!: ConversationToolContext;
    const composition = writer();
    observeManaged(t, "storage", ctx => { context = ctx; });
    const f = await conversationFixture(t, composition);
    model.reply = () => ({ status: "completed", output: [
      { type: "tool.request", callId: "native", data: { name: "storage_applyChanges", arguments: {} } },
      { type: "assistant.message", message: "Separate approval scope" },
      { type: "tool.request", callId: "later", data: { name: "storage_applyChanges", arguments: {} } },
    ] });
    const { runId } = await send(f.runner, { text: "A" }); await until(f.runner, runId, v => v.pendingApprovals?.length === 2);
    await submitDecision(f.runner, runId, approval);
    await until(f.runner, runId, v => v.messages.some(m => m.type === "tool.response" && m.callId === "native") && v.pendingApprovals?.includes("later") === true);
    const path = join(f.recordDirectory, "conversations", `${runId}.jsonl`), saved = await readFile(path), replacement = join(f.recordDirectory, "conversations", ".replacement");
    await writeFile(replacement, saved, { mode: 0o600 }); await rename(replacement, path);
    if (detection === "repeat-approval") await assert.rejects(submitDecision(f.runner, runId, approval), code("IO_FAILED"));
    if (detection === "snapshot") assert.equal((await snapshot(f.runner, runId)).status, "running");
    if (detection === "list") assert.equal((await f.runner.listConversations())[0].runCount, 0);
    if (detection === "get-summary") assert.equal((await getSummary(f.runner, runId))!.runCount, 0);
    await assert.rejects(submitDecision(f.runner, runId, { ...approval, callIds: ["later"] }), code("IO_FAILED"));
    assert.equal(context.abortSignal.aborted, true, "the execution command, not an independent reader, expires parked grants");
    const reader = createConversationRunner(f.options);
    assert.equal((await snapshot(reader, runId)).status, "running", "independent readers only observe saved facts");
    assert.equal((await snapshot(reader, runId)).pendingApprovals, undefined);
    assert.deepEqual(await readFile(path), saved); assert.equal(model.calls.length, 1);
  });

test("old group start shape is rejected and Job never accepts the current Conversation start", async t => {
  const f = await conversationFixture(t), directory = join(f.recordDirectory, "jobs", "example"); await mkdir(directory, { recursive: true, mode: 0o700 });
  const base = { runId: "r00000000", at: "2026-01-01T00:00:00.000Z" };
  const start = { conversationId: base.runId, at: base.at, sequence: 2, type: "tool.start", callIds: ["native"], data: { inputSequence: 1 } };
  assert.equal(checkRunRecord(start), false);
  const native={conversationId:base.runId,at:base.at,sequence:2,type:"tool.start",callId:"native"};
  assert(checkRunRecord(native));
  await writeFile(join(directory,`${base.runId}.jsonl`),recordsJsonl([{...base,sequence:1,type:"job.start",jobId:"example"},native]),{mode:0o600});
  await assert.rejects(prefixRecords(createJobRunner(configuration(f.recordDirectory, f.ledgerFile)), base.runId, 2), code("INVALID_DATA"));
});
