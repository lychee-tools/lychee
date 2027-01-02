import { fixtureMetrics, publishedTotals } from "./conversation/fixture-summary.ts";
/** Shared audit kind never erases stream ownership or becomes the controlled Conversation protocol. */
import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { hangGuardMs } from "./hang-guard.ts";
import { checkFixtureRecord as checkRunRecord } from "./record-check.ts";
import { checkConversationRecord, rebuildConversationResults, type ConversationRecord, createJobRunner, rebuildJobResults, RunnerError } from "../index.ts";
import { ConversationState } from "../conversation/state.ts";

import { summarizeTurn } from "../conversation/turn-summary.ts";
import { conversationTesting } from "../conversation/runner.ts";
import { stringifyJson } from "../json.ts";
import { readConversation } from "../conversation/files.ts";
import { ConversationExecution } from "../conversation/execute.ts";
import type { AuditCallback } from "@lychee-tools/contract";
import { audits as llmFacts } from "./fixtures.ts";
import { event, payload as objectPayload, text } from "./fixtures/audit-events.ts";
import { captureServices } from "../service-definitions.ts";
import { llmResponseAudit } from "./fixtures/llm.ts";
import { summarizeLlmAudit } from "./fixtures/usage.ts";
import { stage2AuditServices, stage2Services, answer, conversationFixture, createConversationRunner, modelFixture, requestCode, until } from "./conversation/fixtures.ts";

const at = "2026-01-01T00:00:00.000Z";
const envelope = { sequence: 2, at };
const responseAudits = { "llm.response": llmResponseAudit };
const material = { type: "job.audit", nested: [{ type: "conversation.audit", text: "service.audit", zero: -0 }], callId: "original|identity" };
function checked(value: unknown): ConversationRecord { assert(checkConversationRecord(value)); return value; }
for (const owner of [{ runId: "r1" }, { conversationId: "c1" }]) test(`service.audit preserves JSON and rejects old outer kinds for ${Object.keys(owner)[0]}`, () => {
  const row = { ...envelope, ...owner, type: "service.audit", service: "llm", event: "custom.fact", payload: material };
  const accepted = checkRunRecord({ ...row });
  assert.equal(accepted, true);
  const { service: _service, ...missing } = row; void _service;
  assert(!checkRunRecord(missing)); assert(!checkRunRecord({ ...row, service: null }));
  assert.equal(Object.hasOwn(row, "runId"), "runId" in owner);
  assert.deepEqual(JSON.parse(stringifyJson(row)), row);
  assert(Object.is(row.payload.nested[0].zero, -0));
  for (const type of ["job.audit", "conversation.audit"]) assert(!checkRunRecord({ ...row, type }));
  for (const extra of [{ runId: "r2", conversationId: "c2" }, { callId: "root-forgery" }, { toolKinds: {} }, { data: {} }, { message: "old" }]) {
    assert(!checkRunRecord({ ...row, ...extra }));
  }
  const native = { ...row, event: "llm.response", payload: { callId: "original|identity", operation: "generate",
    response: { status: "completed", output: material }, metadata: { elapsedMs: 1 } } };
  assert.equal(checkRunRecord({ ...native }), true);
  assert(checkRunRecord({ ...native, payload: material }));
  assert(checkRunRecord({ ...native, payload: { ...native.payload, metadata: { elapsedMs: 1, tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 2 } } } }));
});

function stateWithInput(services = stage2AuditServices) {
  const state = new ConversationState("c1", services);
  const push = (value: object) => state.observe(checked({ ...("type" in value && value.type === "service.audit" ? { service: "llm" } : {}), ...value, conversationId: "c1", sequence: state.sequence + 1, at }));
  push({ type: "conversation.info" }); push({ type: "turn.user", message: "synthetic input" });
  push({ type: "turn.start", turnSequence: 2, instructions: "synthetic system" });
  return { state, push };
}

test("audit event names and auxiliary LLM responses cannot project messages, decide approvals or finish a Conversation", async () => {
  const names = ["job.end", "runner.log", "tool.request", "tool.decision", "tool.start", "tool.response", "turn.assistant", "turn.end",
    "approval.request", "approval.response", "processing.end"];
  const opaque = event("Recorded an opaque test fact.", objectPayload({ type: text, callId: text, nested: { const: material.nested } }, ["type", "callId", "nested"]));
  const services = captureServices({ ...stage2Services, llm: { ...stage2Services.llm,
    audits: { ...stage2Services.llm.audits, ...Object.fromEntries(names.map(name => [name, opaque])) },
  } }, false);
  const { state, push } = stateWithInput(services), context = structuredClone(state.context);
  for (const event of names) push({ type: "service.audit", event, payload: material });
  push({ type: "service.audit", event: "llm.response", payload: { callId: "auxiliary", operation: "generate",
    response: { status: "completed", output: { type: "assistant.message", message: "not a model source" } }, metadata: { elapsedMs: 1 } } });
  assert.deepEqual(state.context, context); assert.deepEqual(state.active?.context,[{role:"user",content:"synthetic input"}]);
  assert.equal(state.decisionsByCallId.size, 0); assert.deepEqual(state.pendingDecisionGroupHeads(), []); assert(state.active);
  assert.throws(() => push({ type: "turn.assistant", message: "not a model source" }), { code: "INVALID_DATA" });
  assert.throws(() => push({ type:"turn.end",turnSequence:2,status:"completed" }), { code: "INVALID_DATA" });
  push({ type: "service.audit", service: "passive", event: "tool.decision", payload: { callId: "forged", decision: "approve" } });
  assert.equal(state.decisionsByCallId.size, 0);
  assert(checkRunRecord({ ...envelope, conversationId: "c1", type: "service.audit", service: "llm", event: "llm.response", payload: {
    callId: "forged-chat", operation: "chat", response: { status: "completed", output: [{ type: "assistant.message", message: "forged" }] }, metadata: { elapsedMs: 1 },
  } }), "Auxiliary chat-shaped payload does not become the main chat protocol");
  const turn = push({ type:"turn.end",turnSequence:2,status:"failed",errorCode:"INTERRUPTED",errorMessage:"synthetic interruption" });
  assert(turn);
  const result = await summarizeTurn(services, turn);
  assert.equal(result.status, "failed"); assert.equal(fixtureMetrics(result.summary).llm.tokenUsage.requests, 1);
  assert.equal(fixtureMetrics(result.summary).storage.writeStats.commits, 0);
});

test("real Conversation auxiliary writer, raw replay and result rebuild share service.audit without altering main history", async t => {
  const model = modelFixture(t);
  model.reply = () => model.calls.length === 1 ? requestCode("native-read", `await llm.generate({ instructions: "synthetic", input: ${JSON.stringify(stringifyJson(material))}, outputSchema: { type: "object" } }); return ${JSON.stringify(material)};`) : answer("controlled answer");
  const f = await conversationFixture(t, { configureServices: ({ llm, storage }) => ({ llm, storage: storage! }) });
  const handle = await f.runner.createConversation(); await handle.sendMessage({ text: "synthetic input" });
  await until(f.runner, handle.conversationId, view => view.status === "idle");
  const path = join(f.recordDirectory, "conversations", `${handle.conversationId}.jsonl`), bytes = await readFile(path, "utf8");
  const rows = bytes.trim().split("\n").map(line => checked(JSON.parse(line)));
  const audits = rows.filter(row => row.type === "service.audit");
  const auxiliary = audits.filter(row => row.service === "llm");
  assert.deepEqual(auxiliary.map(row => row.event), ["llm.request", "llm.response"]);
  assert(auxiliary.every(row => "conversationId" in row && !Object.hasOwn(row, "runId") && !Object.hasOwn(row, "callId")));
  const main = audits.filter(row => row.service === "chat");
  assert.deepEqual(main.map(row => row.event), ["chat.request", "chat.response", "chat.request", "chat.response"]);
  for (const row of main) {
    assert(row.payload && typeof row.payload === "object" && !Array.isArray(row.payload));
    for (const key of ["request", "output", "input", "instructions", "tools"]) assert(!Object.hasOwn(row.payload, key));
  }
  const input = model.calls[1].native.input;
  assert.equal(input.filter(row => row.type === "function_call_output").length, 1);
  assert(!input.some(row => "event" in row));
  const controller = new AbortController(), replay: ConversationRecord[] = [];
  try { for await (const row of handle.subscribeRecords({ signal: controller.signal })) {
    replay.push(row); if (replay.length === rows.length) break;
  } } finally { controller.abort(); }
  assert.deepEqual(replay, rows);
  const scan = await readConversation(path, handle.conversationId, { services: stage2AuditServices, collectResults: true });
  const resultRow = scan.results.at(-1);
  assert(resultRow?.type === "run.result");
  const usage = fixtureMetrics(resultRow.summary);
  assert.equal(scan.state.active, undefined); assert.equal(usage.chat.tokenUsage.requests, 2);
  assert.equal(usage.llm.tokenUsage.requests, 1);
  const before = await handle.getSummary(); assert.equal(publishedTotals(before).tokenUsage.requests, 3);
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const calls = model.calls.length;
  await rebuildConversationResults({ recordDirectory: f.recordDirectory, services: stage2Services });
  await f.runner.rebuildConversationResults();
  assert.equal(model.calls.length, calls);
  assert.deepEqual(await handle.getSummary(), before);
  const summaryPath = join(f.recordDirectory, "results", "conversations", `${handle.conversationId}.jsonl`);
  const stored = (await readFile(summaryPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(stored.at(-1), resultRow);
  assert.equal(await readFile(path, "utf8"), bytes);
});

const tokens = (inputTokens: number, cacheReadTokens = 0) => ({ inputTokens, outputTokens: 1, cacheReadTokens, cacheWriteTokens: 0, reasoningTokens: 0 });
const metering = { callId: "model-1", operation: "generate", response: { status: "completed", output: null },
  metadata: { elapsedMs: 0, tokenUsage: tokens(1, 1) } };
const contradictory = { ...metering, metadata: { elapsedMs: 0, tokenUsage: tokens(1, 2) } };
const auditResponse = (payload: unknown) => ({ type: "service.audit", service: "llm", event: "llm.response", payload });
function meteringTurn(conversationId: string, ...auxiliary: object[]) {
  const request = (callId:string) => ({type:"service.audit",service:"chat",event:"chat.request",
    payload:{callId,provider:"fixture",model:"fixture",timeoutMs:1,instructionsSha256:"a".repeat(64),toolsSha256:"b".repeat(64)}});
  const reply=(callId:string)=>({type:"service.audit",service:"chat",event:"chat.response",
    payload:{callId,status:"completed",elapsedMs:0,tokenUsage:tokens(10)}});
  const rows=[
    {type:"conversation.info"},{type:"turn.user",message:"synthetic"},{type:"turn.start",turnSequence:2,instructions:"synthetic system"},
    request("model-1"),reply("model-1"),{type:"tool.request",callId:"tool",name:"lookup",arguments:{},kind:"read"},
    {type:"tool.start",callId:"tool"},...auxiliary,{type:"tool.response",callId:"tool",status:"completed",result:null},
    request("model-2"),reply("model-2"),{type:"turn.assistant",message:"done"},{type:"turn.end",turnSequence:2,status:"completed"},
  ];
  return rows.map((row,i)=>checked({...row,conversationId,at,sequence:i+1}));
}

for (const [name, payload] of Object.entries({
  "cache exceeds local input": contradictory,
  "non-number cache count": { ...metering, metadata: { ...metering.metadata, tokenUsage: { ...tokens(8), cacheReadTokens: "1" } } },
  "negative input count": { ...metering, metadata: { ...metering.metadata, tokenUsage: { ...tokens(8), inputTokens: -1 } } },
  "generate claims search": { ...metering, metadata: { ...metering.metadata, webSearchUsage: { searchCalls: 3, complete: true } } },
  "fractional output count": { ...metering, metadata: { ...metering.metadata, tokenUsage: { ...tokens(8), outputTokens: 1.5 } } },
})) test(`${name} replays unchanged but cannot publish Job or Conversation usage`, async t => {
  const f = await conversationFixture(t), conversationId = "synthetic", folder = join(f.recordDirectory, "conversations");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const source = join(folder, `${conversationId}.jsonl`), output = join(f.recordDirectory, "results", "conversations", `${conversationId}.jsonl`);
  // Response-first and cross-stage operation disagreement keep the existing auxiliary metering semantics.
  const before = { type: "service.audit", service: "llm", event: "llm.request", payload: llmFacts(metering.callId, undefined, "search").before };
  const save = async (...facts: object[]) => {
    const rows = meteringTurn(conversationId, ...facts), bytes = rows.map(row => stringifyJson(row) + "\n").join("");
    await writeFile(source, bytes, { mode: 0o600 }); return { rows, bytes };
  };
  await save(auditResponse(metering), before);
  await rebuildConversationResults({ recordDirectory: f.recordDirectory, services: stage2Services });
  const handle = await f.runner.getConversation({ conversationId: conversationId }); assert(handle);
  const good = await handle.getSummary();
  assert.equal(publishedTotals(good).tokenUsage.requests, 3); assert.equal(publishedTotals(good).tokenUsage.inputTokens, 21); assert.equal(publishedTotals(good).tokenUsage.cacheReadTokens, 1);
  assert.deepEqual(publishedTotals(good).webSearchUsage, { searchCalls: 0, incompleteRequests: 0 });
  const previous = await readFile(output), bad = await save(auditResponse(payload));
  const scan = await readConversation(source, conversationId, { services: stage2AuditServices });
  assert.equal(scan.state.sequence, bad.rows.length); assert.equal(scan.state.active, undefined); assert(scan.firstTurnSummaryFault);
  const replay: ConversationRecord[] = [];
  for await (const row of handle.subscribeRecords({ signal: AbortSignal.timeout(hangGuardMs) })) {
    replay.push(row); if (replay.length === bad.rows.length) break;
  }
  assert.deepEqual(replay, bad.rows); // terminal as well as the invalid metering JSON
  const badShape = name === "non-number cache count";
  await assert.rejects(rebuildConversationResults({ recordDirectory: f.recordDirectory, services: stage2Services }), badShape
    ? { code: "INVALID_DATA", phase: "conversation.read", conversationId, turnSequence: 2 }
    : { code: "INVALID_DATA", phase: "conversation.summary_usage", conversationId, turnSequence: 2 });
  assert.deepEqual(await readFile(output), previous); assert.deepEqual(await handle.getSummary(), good);
  assert.equal(await readFile(source, "utf8"), bad.bytes);

  const services = { llm: { description: "Synthetic scoped test service.", audits: responseAudits, summarizeAudit: summarizeLlmAudit, clientFactory: async (emit: AuditCallback) => ({ emit, async [Symbol.asyncDispose]() {} }) } };
  const job = createJobRunner({ recordDirectory: f.recordDirectory, services });
  const goodJob = await job.run({ jobId: "metering", async execute({ llm }) { await llm.emit({ event: "llm.response", payload: metering }); } });
  const jobSummary = join(f.recordDirectory, "results", "jobs", "metering.jsonl"), earlier = await readFile(jobSummary);
  let failedRunId: string | undefined;
  if (badShape) {
    const failed = await job.run({ jobId: "metering", async execute({ llm }) {
      await assert.rejects(llm.emit({ event: "llm.response", payload }), { code: "INVALID_ARGUMENT", phase: "audit.entry" });
    } });
    assert.equal(failed.status, "failed"); assert.equal(failed.errorCode, "RECORDING_FAILED");
    const rows = await Array.fromAsync(job.subscribeRecords({ runId: failed.runId, signal: AbortSignal.timeout(hangGuardMs) }));
    assert(!rows.some(row => row.type === "service.audit"));
    assert.deepEqual(await job.getRunResult(goodJob.runId), goodJob);
    return;
  }
  await assert.rejects(job.run({ jobId: "metering", async execute({ llm }) {
    await llm.emit({ event: "llm.response", payload: { ...metering, callId: "good", metadata: { elapsedMs: 0, tokenUsage: tokens(20) } } });
    await llm.emit({ event: "llm.response", payload });
  } }), cause => {
    assert(RunnerError.is(cause)); assert.equal(cause.code, "IO_FAILED"); assert.equal(cause.phase, "summarize_run");
    failedRunId = cause.runId; return true;
  });
  assert(failedRunId);
  const reader = createJobRunner({ recordDirectory: f.recordDirectory, services: {} });
  const records = await Array.fromAsync(reader.subscribeRecords({ runId: failedRunId, signal: AbortSignal.timeout(hangGuardMs) }));
  const lastAudit = records.at(-2); assert(lastAudit?.type === "service.audit"); assert.deepEqual(lastAudit.payload, payload);
  assert.equal(records.at(-1)?.type, "job.end"); assert.equal(await reader.getRunResult(failedRunId), null);
  const jobSource = join(f.recordDirectory, "jobs", "metering", `${failedRunId}.jsonl`), raw = await readFile(jobSource);
  await assert.rejects(rebuildJobResults({ recordDirectory: f.recordDirectory, services }), { code: "IO_FAILED", phase: "summarize_run" });
  assert.deepEqual(await readFile(jobSource), raw); assert.deepEqual(await readFile(jobSummary), earlier);
  assert.deepEqual(await job.getRunResult(goodJob.runId), goodJob);
});

test("Job checks complete LLM repeats before counting them on write, replay, and rebuild", async t => {
  const f = await conversationFixture(t), recordDirectory = f.recordDirectory, jobId = "repeat";
  const first = { event: "llm.response", payload: metering };
  // Only the business output changes. Equal metrics cannot hide a conflicting record.
  const conflict = { ...first, payload: { ...metering, response: { status: "completed", output: "different" } } };
  const services = { llm: { description: "Synthetic scoped test service.", audits: responseAudits, summarizeAudit: summarizeLlmAudit, clientFactory: async (emit: AuditCallback) => ({ emit, async [Symbol.asyncDispose]() {} }) } };
  const runner = createJobRunner({ recordDirectory, services });
  const result = await runner.run({ jobId, async execute({ llm }) {
    await llm.emit(first); await llm.emit(first);
    await assert.rejects(llm.emit(conflict), { code: "INVALID_DATA", phase: "facts" });
  } });
  assert.equal(result.status, "failed"); assert.equal(result.errorCode, "RECORDING_FAILED");
  assert.equal(fixtureMetrics(result.summary).llm.tokenUsage.requests, 1);
  const source = join(recordDirectory, "jobs", jobId, `${result.runId}.jsonl`);
  const summary = join(recordDirectory, "results", "jobs", `${jobId}.jsonl`), saved = await readFile(summary);
  const rows = (await readFile(source, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.filter(row => row.type === "service.audit").length, 2);
  const duplicate = rows.findLast(row => row.type === "service.audit"); duplicate.payload = conflict.payload;
  await writeFile(source, rows.map(row => stringifyJson(row) + "\n").join(""));
  await assert.rejects(Array.fromAsync(runner.subscribeRecords({ runId: result.runId, signal: AbortSignal.timeout(hangGuardMs) })), { code: "INVALID_DATA" });
  await assert.rejects(rebuildJobResults({ recordDirectory, services }), { code: "INVALID_DATA" });
  assert.deepEqual(await readFile(summary), saved);
});

test("Conversation compares complete auxiliary LLM repeats before metering", async t => {
  const first = auditResponse(metering);
  const conflict = auditResponse({ ...metering, response: { ...metering.response, output: "different" } });
  // The same state transition is used by staged append and raw replay.
  const { push } = stateWithInput();
  push(first); push(first);
  assert.throws(() => push(conflict), { code: "INVALID_DATA", phase: "facts" });
  const f = await conversationFixture(t), conversationId = "repeat", folder = join(f.recordDirectory, "conversations");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const source = join(folder, `${conversationId}.jsonl`), summary = join(f.recordDirectory, "results", "conversations", `${conversationId}.jsonl`);
  const write = (...entries: object[]) => writeFile(source, meteringTurn(conversationId, ...entries).map(row => stringifyJson(row) + "\n").join(""), { mode: 0o600 });
  await write(first, first);
  await rebuildConversationResults({ recordDirectory: f.recordDirectory, services: stage2Services });
  const last = (await readConversation(source, conversationId, { services: stage2AuditServices, collectResults: true })).results.at(-1);
  assert(last?.type === "run.result");
  const usage = fixtureMetrics(last.summary);
  assert.equal(usage?.chat.tokenUsage.requests,2);assert.equal(usage?.llm.tokenUsage.requests,1);
  const saved = await readFile(summary);
  await write(first, conflict);
  await assert.rejects(readConversation(source, conversationId, { services: stage2AuditServices }), { code: "INVALID_DATA" });
  await assert.rejects(rebuildConversationResults({ recordDirectory: f.recordDirectory, services: stage2Services }), { code: "INVALID_DATA" });
  assert.deepEqual(await readFile(summary), saved);
});

test("live Conversation saves the terminal and warns once without advancing the invalid derived collection", async t => {
  const model = modelFixture(t); let warnings = 0;
  model.reply = () => model.calls.length === 1 ? requestCode("model-tool", 'await llm.generate({ instructions: "synthetic", input: "independent", outputSchema: { type: "object" } }); return {};') : answer("done");
  const audit = ConversationExecution.prototype.audit;
  t.mock.method(ConversationExecution.prototype, "audit", function(this: ConversationExecution, ...[service, entry]: Parameters<typeof audit>) {
    return audit.call(this, service, service === "llm" && entry.event === "llm.response"
      ? { ...entry, payload: { ...entry.payload as object, metadata: contradictory.metadata } } : entry);
  });
  t.mock.method(process, "emitWarning", (message: unknown, options: unknown) => {
    warnings++; assert.match(String(message), /conversation.result_append/);
    assert.equal((options as { code: string }).code, "RUNNER_CONVERSATION_RESULT");
  });
  const f = await conversationFixture(t, { configureServices: ({ llm, storage }) => ({ llm, storage: storage! }) });
  const handle = await f.runner.createConversation(), root = await realpath(f.recordDirectory), conversationId = handle.conversationId;
  const raw = join(root, "conversations", `${conversationId}.jsonl`), index = join(root, "results", "conversations", `${conversationId}.jsonl`), original = await readFile(index);
  for (const [input, calls] of [["first", 2], ["next", 3]] as const) {
    await handle.sendMessage({ text: input });
    await until(f.runner, conversationId, view => view.status === "idle" && model.calls.length === calls);
    await conversationTesting.flush(root, conversationId);
    assert.equal(warnings, 1); assert.deepEqual(await readFile(index), original);
  }
  const rows = (await readFile(raw, "utf8")).trim().split("\n").map(line => checked(JSON.parse(line)));
  assert.deepEqual(rows.filter(row=>row.type==="turn.end").map(row=>row.status),["completed","completed"]);
  const replay=await readConversation(raw,conversationId, { services: stage2AuditServices });
  assert.equal(replay.state.sequence, rows.length);
  assert(replay.firstTurnSummaryFault);
  await conversationTesting.releaseOwner(root);
  await assert.rejects(rebuildConversationResults({ recordDirectory: root, services: stage2Services }), { code: "INVALID_DATA" });
  assert.deepEqual(await readFile(index), original);
  const reloaded = createConversationRunner(f.options), cold = await reloaded.getConversation({ conversationId: conversationId }); assert(cold);
  await cold.sendMessage({ text: "after releasing owner" });
  await until(reloaded, conversationId, view => view.status === "idle" && model.calls.length === 4);
  await conversationTesting.flush(root, conversationId);
  assert.deepEqual(await readFile(index), original); assert.equal(warnings, 2, "cold recorder also retains the gap without blocking execution");
});
