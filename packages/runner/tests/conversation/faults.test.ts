import { readArguments } from "./fixtures.ts";
import { event, number, payload as auditPayload, text } from "../fixtures/audit-events.ts";
import { outcomeFields } from "./fixture-fields.ts";
import { jsonObject } from "../record-view.ts";
import { isToolResult, createConversationRunner, send, stop, subscribe } from "./fixtures.ts";
/** Durable barriers, observer races and untrusted tool values, with local fault injection only. */
import assert from "node:assert/strict";
import { realpath, readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { testGuardMs } from "../hang-guard.ts";
import { observeThroughTurnEnd } from "./observe.ts";

import { io } from "../../store/files.ts";
import { createConversationRunner as createRunner, RunnerError } from "../../index.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { ConversationExecution } from "../../conversation/execute.ts";
import type { AuditCallback } from "@lychee-tools/contract";
import { code } from "../fixtures.ts";
import { answer, conversationFixture, conversationRows, injectedOptions, modelFixture, noArguments, requestTool, requestRead, snapshot, submitDecision, until } from "./fixtures.ts";
import { operation } from "./operation-fixtures.ts";

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test("stop accepted while an admitted model awaits request auditing is not a recording failure", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  model.beforeChat = async () => { entered.resolve(); await release.promise; };
  const { runId } = await send(f.runner, { text: "A" }); await entered.promise; await stop(f.runner, { runId }); release.resolve();
  const view = await until(f.runner, runId, v => v.status === "idle");
  const terminal=view.messages.at(-1);assert(terminal?.type==="turn.end"&&terminal.status==="stopped");
  assert.equal(view.messages.some(m=>m.type==="turn.end"&&m.status==="failed"),false);
  const rows = await conversationRows(f.recordDirectory, runId);
  assert.deepEqual(rows.filter(row=>row.type==="turn.end"),[terminal]);
  const audit=rows.filter(row=>row.type==="service.audit").filter(row=>row.service==="chat");
  assert.deepEqual(audit.map(row=>row.event),["chat.request","chat.response"]);
  assert.equal(jsonObject(audit[1].payload).status,"cancelled");
  assert.equal(jsonObject(audit[0].payload).callId,jsonObject(audit[1].payload).callId);
});

test("a torn projection after a complete response audit does not admit tools or invent output on recovery", async t => {
  const model = modelFixture(t); let executions = 0;
  const f = await conversationFixture(t, { fixtureOperations: [{ name: "lookup", description: "read", parameters: noArguments, resultSchema: { type: "number" },
    invoke() { executions++; return 1; } }] });
  model.reply = () => requestRead(); const write = io.write; let broken = false, targeted: number | undefined;
  const failed = Promise.withResolvers<void>();
  t.mock.method(process, "emitWarning", (_message: unknown, options: { code?: string }) => { if (options.code === "RUNNER_CONVERSATION_RECORDING") failed.resolve(); });
  const mock = t.mock.method(io, "write", async (handle: Parameters<typeof io.write>[0], bytes: Buffer) => {
    if (targeted === handle.fd) throw new Error("Synthetic write failure");
    if (!broken && bytes.toString().includes('"type":"tool.request"')) {
      broken = true; targeted = handle.fd;
      return write(handle, bytes.subarray(0, bytes.indexOf(10)));
    }
    return write(handle, bytes);
  });
  const { runId } = await send(f.runner, { text: "A" });
  await failed.promise; // Writer diagnostics are not an independent file reader's error channel.
  const observation = new AbortController(), reader = subscribe(f.runner, { runId, signal: observation.signal });
  const raw=await readFile(join(f.recordDirectory,"conversations",runId+".jsonl"),"utf8");
  const parts=raw.split("\n"), suffix=parts.pop();
  assert.match(suffix??"",/"type":"tool.request"/,"failed projection lacks its durable newline");
  const rows=parts.map(line=>JSON.parse(line));
  for (const [index] of parts.entries()) {const observed=await reader.next();assert(!observed.done&&observed.value.sequence===index+1);}
  const pending = reader.next(); await tick(); observation.abort(); assert.equal((await pending).done, true);
  await tick(); await tick(); assert.equal(executions, 0); mock.mock.restore();
  const last=rows.at(-1);assert(last?.type==="service.audit"&&last.service==="chat"&&last.event==="chat.response");
  assert(!rows.some(row=>row.type==="tool.request"));
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const recovered = createConversationRunner(f.options); await stop(recovered, { runId });
  const view = await snapshot(recovered, runId);
  assert.equal(view.messages.filter(m=>m.type==="tool.request"||m.type==="tool.response").length,0);
  assert(view.messages.some(m=>m.type==="turn.end"&&m.status==="failed"&&m.errorCode==="INTERRUPTED"));
  assert.equal(model.calls.length, 1); assert.equal(executions, 0);
});

test("new and continued inputs obey the JSONL record boundary before publishing bytes", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), marker = "SYNTHETIC_OVERSIZED_RECORD";
  const byteLength = Buffer.byteLength;
  t.mock.method(Buffer, "byteLength", (...args: Parameters<typeof Buffer.byteLength>) => {
    const value = args[0];
    // Exercise the existing record envelope limit without allocating a 100MB test message.
    return typeof value === "string" && value.includes(marker) && value.includes('"conversationId"') && value.includes('"turn.user"')
      ? 100_000_001 : Reflect.apply(byteLength, Buffer, args);
  });
  await assert.rejects(send(f.runner, { text: marker }), code("INVALID_ARGUMENT"));
  assert.equal((await f.runner.listConversations())[0].runCount, 0); assert.equal(model.calls.length, 0);
  const { runId } = await send(f.runner, { text: "A" });
  await until(f.runner, runId, v => v.status === "idle" && v.messages.length === 2);
  const path = join(f.recordDirectory, "conversations", `${runId}.jsonl`), before = await readFile(path);
  await assert.rejects(send(f.runner, { runId, text: marker }), code("INVALID_ARGUMENT"));
  assert.deepEqual(await readFile(path), before); assert.equal(model.calls.length, 1);
  await send(f.runner, { runId, text: "After rejection" });
  await until(f.runner, runId, v => v.status === "idle" && v.messages.length === 4);
});

test("a tool result rejected at the JSONL boundary is a recording failure, not a model failure", async t => {
  const model = modelFixture(t), marker = "SYNTHETIC_TOOL_RECORD_OVERFLOW", byteLength = Buffer.byteLength;
  const f = await conversationFixture(t, { fixtureOperations: [{ name: "lookup", description: "read", parameters: noArguments,
    resultSchema: { type: "string" }, invoke: () => (marker) }] });
  t.mock.method(Buffer, "byteLength", (...args: Parameters<typeof Buffer.byteLength>) => {
    const value = args[0];
    return typeof value === "string" && value.includes(marker) && value.includes('"conversationId"') && value.includes('"tool.response"')
      ? 100_000_001 : Reflect.apply(byteLength, Buffer, args);
  });
  model.reply = () => requestRead();
  const { runId } = await send(f.runner, { text: "A" });
  const view = await until(f.runner, runId, v => v.status === "idle");
  assert.ok(view.messages.some(m => (m.type === "turn.end" && m.status === "failed") && m.errorCode === "RECORDING_FAILED"));
  assert.ok(view.messages.some(m => isToolResult(m) && m.status === "failed"));
  assert.equal(JSON.stringify(view).includes(marker), false); assert.equal(model.calls.length, 1);
});

test("request persistence failure prevents inference and leaves no false acknowledgement", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), write = io.write;
  t.mock.method(io, "write", (handle: Parameters<typeof io.write>[0], bytes: Buffer) => {
    if (bytes.toString().includes('"type":"turn.user"')) return Promise.reject(new Error("disk failure"));
    return write(handle, bytes);
  });
  await assert.rejects(send(f.runner, { text: "A" }), code("IO_FAILED"));
  assert.equal(model.calls.length, 0); assert.equal((await f.runner.listConversations())[0].runCount, 0);
});

for (const mode of ["logical", "write"] as const) test(`admitted service audit after a ${mode} recording fault`, { timeout: testGuardMs }, async t => {
  const model = modelFixture(t), f = await conversationFixture(t);
  const outcome = Promise.withResolvers<string[]>(), quarantine = Promise.withResolvers<void>();
  let starts = 0, effects = 0, writeFaults = 0;
  if (mode === "write") {
    const write = io.write, emit = process.emitWarning;
    t.mock.method(io, "write", (handle: Parameters<typeof write>[0], bytes: Buffer) => {
      if (bytes.includes('"event":"fixture.inject"')) {
        writeFaults++;
        return Promise.reject(Object.assign(new Error("Synthetic write failure"), { code: "ENOSPC" }));
      }
      return write(handle, bytes);
    });
    t.mock.method(process, "emitWarning", (...args: Parameters<typeof emit>) => {
      if (typeof args[1] === "object" && args[1].code === "RUNNER_CONVERSATION_RECORDING") quarantine.resolve();
      else Reflect.apply(emit, process, args);
    });
  }
  const options = injectedOptions(f.options);
  const faultPayload = auditPayload({ callId: text, value: number }, ["callId", "value"]);
  const runner = createRunner({ ...options, services: {
    chat: options.services.chat,
    synthetic: { description: "Synthetic scoped test service.", audits: {
      "fixture.request": event("Started a synthetic operation.", faultPayload),
      "fixture.inject": event("Attempted the injected recorder fault.", faultPayload),
      "fixture.marker": event("Reached the side-effect gate.", faultPayload),
      "fixture.response": event("Finished the synthetic operation.", faultPayload),
    }, operations: { perform: operation("read", "Perform", noArguments, { type: "number" }) }, async clientFactory(audit: AuditCallback) {
      async function record(event: string, value: number): Promise<string> {
        try { await audit({ event, payload: { callId: "admitted", value } }); return "ACK"; }
        catch (cause) {
          if (RunnerError.is(cause)) return cause.code;
          if (cause instanceof Error && cause.message === "Audit scope acknowledgement failed.") return "FAULTED_ACK";
          throw cause;
        }
      }
      return { async perform() {
        starts++;
        try {
          const began = await record("fixture.request", 0);
          const injected = await record("fixture.inject", mode === "write" ? 1 : Infinity);
          const request = await record("fixture.request", 0);
          const marker = await record("fixture.marker", 2);
          if (marker === "ACK") effects++; // An admitted operation can act after its audit is saved.
          const response = await record("fixture.response", effects);
          outcome.resolve([began, injected, request, marker, response]);
          return effects;
        } catch (cause) { outcome.reject(cause); throw cause; }
      }, async [Symbol.asyncDispose]() {} };
    } },
  } });
  model.reply = () => requestRead("tool-one", "synthetic.perform");
  const handle = await runner.createConversation();
  await handle.sendMessage({ text: "Synthetic recording fault" });
  assert.deepEqual(await outcome.promise, mode === "write"
    ? ["ACK", "IO_FAILED", "FAULTED_ACK", "FAULTED_ACK", "FAULTED_ACK"]
    : ["ACK", "INVALID_ARGUMENT", "FAULTED_ACK", "ACK", "ACK"]);
  if (mode === "write") await quarantine.promise;
  else {
    await observeThroughTurnEnd(handle);
    await conversationTesting.flush(await realpath(f.recordDirectory), handle.conversationId);
  }
  const rows = await conversationRows(f.recordDirectory, handle.conversationId);
  assert.deepEqual(rows.flatMap(row => row.type === "service.audit" && row.service === "synthetic" ? [row.event] : []),
    mode === "write" ? ["fixture.request"] : ["fixture.request", "fixture.marker", "fixture.response"]);
  const terminal = rows.filter(row => row.type === "turn.end");
  if (mode === "write") assert.deepEqual(terminal, [], "a quarantined recorder cannot save a terminal");
  else {
    assert.equal(terminal.length, 1);
    assert(terminal[0].status === "failed" && terminal[0].errorCode === "RECORDING_FAILED");
    const closure = rows.find(isToolResult);
    assert(closure?.status === "failed");
    assert.equal(jsonObject(closure.result).code, terminal[0].errorCode);
  }
  assert.deepEqual({ starts, effects, writeFaults, modelCalls: model.calls.length }, mode === "write"
    ? { starts: 1, effects: 0, writeFaults: 1, modelCalls: 1 }
    : { starts: 1, effects: 1, writeFaults: 0, modelCalls: 1 });
});

for (const value of [undefined, new Date(), "wrong schema", new Uint8Array([1])]) {
  test(`invalid read operation result produces a tool failure (${typeof value})`, async t => {
    const model = modelFixture(t), f = await conversationFixture(t, { fixtureOperations: [{ name: "lookup", description: "Read", parameters: noArguments,
      resultSchema: { type: "number" }, invoke: () => value }] });
    model.reply = () => model.calls.length === 1 ? requestRead() : answer();
    const { runId } = await send(f.runner, { text: "A" });
    const view = await until(f.runner, runId, v => v.status === "idle");
    const failure = view.messages.find(isToolResult);
    assert(failure?.status === "failed");
    assert.equal(jsonObject(failure.result).code, "CODE_SCRIPT");
    assert.equal(model.calls.length, 2);
  });
}

test("failed turn closes both started and unstarted calls in request order", async t => {
  const model = modelFixture(t);
  const log = ConversationExecution.prototype.log;
  t.mock.method(ConversationExecution.prototype, "log", function(this: ConversationExecution, ...[level, event, payload]: Parameters<typeof log>) {
    return log.call(this, level, event, event === "Code nested call finished." ? { invalid: Infinity } : payload);
  });
  let executions = 0;
  const f = await conversationFixture(t, {
    fixtureOperations: [{ name: "lookup", description: "read", parameters: noArguments, resultSchema: { type: "number" },
      invoke() { executions++; return 1; } }],
  });
  model.reply = () => ({ status: "completed", output: ["first", "second"].map(callId => ({
    type: "tool.request", callId, data: readArguments("fixture.lookup", {}),
  })) });
  const { runId } = await send(f.runner, { text: "A" });
  const view = await until(f.runner, runId, v => v.status === "idle" && v.messages.some(m => m.type === "turn.end"));
  const rows = await conversationRows(f.recordDirectory, runId);
  const end = view.messages.at(-1);
  assert(end?.type === "turn.end" && end.status === "failed" && end.errorCode === "RECORDING_FAILED");
  assert.deepEqual(rows.flatMap(row => row.type === "tool.start" ? [row.callId] : []), ["first"]);
  assert.deepEqual(rows.filter(isToolResult).map(row => [row.callId, row.status, jsonObject(row.result).code]), [
    ["first", "failed", end.errorCode],
    ["second", "failed", end.errorCode],
  ]);
  assert.equal(executions, 1);
  assert.equal(model.calls.length, 1);
});

for (const recordingFault of [false, true]) test(`managed write error with ${recordingFault ? "an audit fault" : "recorded audit evidence"}`, async t => {
  const model = modelFixture(t), message = "One output was written; verify the destination before retrying.";
  const callId = "write-one", effects = { created: ["output.txt"] };
  const f = await conversationFixture(t, {
    configureServices: () => ({ writer: { description: "Synthetic writer", audits: {
      "writer.request": event("Admitted the synthetic write.", auditPayload({ callId: text }, ["callId"])),
      "writer.response": event("Recorded the synthetic write outcome.", auditPayload({ callId: text, effects: auditPayload({ created: { type: "array", items: text } }, ["created"]), count: number }, ["callId", "effects", "count"])),
    }, operations: { save: operation("write", "Save", noArguments, { type: "boolean" }) },
      async clientFactory(audit: AuditCallback) {
        return { async save() {
          await audit({ event: "writer.request", payload: { callId } });
          const response = audit({ event: "writer.response", payload: { callId, effects, count: recordingFault ? Infinity : 1 } });
          if (recordingFault) await assert.rejects(response, code("INVALID_ARGUMENT"));
          else await response;
          throw Object.assign(new Error(message), { effects });
        } };
      },
    } }),
  });
  model.reply = () => model.calls.length === 1 ? requestTool(callId, "writer_save") : answer();
  const { runId } = await send(f.runner, { text: "Write an output" });
  await until(f.runner, runId, v => v.pendingApprovals?.includes(callId) === true);
  await submitDecision(f.runner, runId, { callIds: [callId], decision: "approve" });
  const view = await until(f.runner, runId, v => v.status === "idle");
  const rows = await conversationRows(f.recordDirectory, runId), end = rows.at(-1);
  const response = view.messages.find(isToolResult);
  const audit = rows.find(row => row.type === "service.audit" && row.service === "writer" && row.event === "writer.response");
  assert(response?.callId === callId && response.status === "failed" && end?.type === "turn.end");
  if (recordingFault) {
    assert(end.status === "failed" && end.errorCode === "RECORDING_FAILED");
    assert.deepEqual(response.result, { code: "RECORDING_FAILED", message: "This turn did not produce a confirmed tool result." });
    assert.equal(audit, undefined);
    assert.equal(model.calls.length, 1);
  } else {
    const expected = { status: "failed", result: { name: "Error", message } };
    assert.equal(end.status, "completed");
    assert.deepEqual(outcomeFields(response), expected);
    assert(audit?.type === "service.audit" && audit.sequence < response.sequence);
    assert.deepEqual(audit.payload, { callId, effects, count: 1 });
    assert.equal(model.calls.length, 2);
    const output = model.calls[1].native.input.find(item => item.type === "function_call_output" && item.call_id === callId);
    assert(output?.type === "function_call_output" && typeof output.output === "string");
    assert.deepEqual(JSON.parse(output.output), { ...expected, review: { decision: "approve" } });
  }
});

const factoryFailure = { status: "failed", result: { name: "Error", message: "Tool dependencies are temporarily unavailable." } };
const factoryDetail = "PRIVATE_FACTORY_INITIALIZATION_DETAIL";
const unavailableAnswer = "The tool dependency is unavailable.";

for (const mode of ["synchronous", "asynchronous"] as const) test(`${mode} auxiliary factory failure is a private diagnostic and a recoverable tool response`, async t => {
  const model = modelFixture(t);
  let factories = 0;
  const f = await conversationFixture(t, {
    configureServices: () => ({ broken: { description: "Synthetic unavailable service", audits: {}, operations: { lookup: operation("read", "Read", noArguments, { type: "number" }) },
      clientFactory() {
        factories++;
        const cause = new Error(factoryDetail, { cause: new Error("PRIVATE_NESTED_FACTORY_CAUSE") });
        if (mode === "synchronous") throw cause;
        return Promise.reject(cause);
      },
    } }),
  });
  model.reply = () => model.calls.length === 1 ? requestRead("tool-one", "broken.lookup") : answer(unavailableAnswer);
  const { runId } = await send(f.runner, { text: "Read" });
  const view = await until(f.runner, runId, v => v.status === "idle");
  const rows = await conversationRows(f.recordDirectory, runId), end = rows.at(-1);
  const started = rows.find(row => row.type === "tool.start"), response = view.messages.find(isToolResult);
  const diagnostic = rows.find(row => row.type === "runner.log");
  assert(started && diagnostic?.type === "runner.log" && response && started.sequence < diagnostic.sequence && diagnostic.sequence < response.sequence);
  assert.equal(diagnostic.event, "conversation.dependency_failed");
  assert.equal(jsonObject(diagnostic.payload).message, factoryDetail);
  assert.equal(jsonObject(jsonObject(diagnostic.payload).cause).message, "PRIVATE_NESTED_FACTORY_CAUSE");
  assert.deepEqual(outcomeFields(response), factoryFailure);
  assert.equal(model.calls.length, 2);
  assert.deepEqual(model.calls[1].messages.find(m => m.type === "tool.response"), { type: "tool.response", callId: "tool-one", data: factoryFailure });
  assert.doesNotMatch(JSON.stringify([response, model.calls[1]]), /PRIVATE_.*FACTORY/);
  assert(view.messages.some(row => row.type === "turn.assistant" && row.message === unavailableAnswer));
  assert(end?.type === "turn.end" && end.status === "completed");
  assert.equal(factories, 1);
});

test("an approved write member with a failed factory drains acquired clients and skips later members", async t => {
  const model = modelFixture(t);
  let disposals = 0, factories = 0;
  const f = await conversationFixture(t, {
    configureServices: () => ({
      earlier: { description: "Synthetic earlier service", audits: { "fixture.disposed": { description: "Disposed the earlier client." } }, async clientFactory(audit: AuditCallback) {
        return { async [Symbol.asyncDispose]() { disposals++; await audit({ event: "fixture.disposed" }); } };
      } },
      writer: { description: "Synthetic writer", audits: {}, operations: { save: operation("write", "Save", noArguments, { type: "boolean" }) },
        async clientFactory() { factories++; throw new Error(factoryDetail); } },
    }),
  });
  model.reply = () => model.calls.length === 1 ? ({ status: "completed", output: ["first", "second"].map(callId => ({
    type: "tool.request", callId, data: { name: "writer_save", arguments: {} },
  })) }) : answer(unavailableAnswer);
  const { runId } = await send(f.runner, { text: "Write" });
  await until(f.runner, runId, v => v.pendingApprovals?.includes("first") === true);
  await submitDecision(f.runner, runId, { callIds: ["first", "second"], decision: "approve" });
  await until(f.runner, runId, v => v.status === "idle");
  const rows = await conversationRows(f.recordDirectory, runId), end = rows.at(-1);
  const [first, second] = rows.filter(isToolResult), audit = rows.find(row => row.type === "service.audit" && row.event === "fixture.disposed");
  assert(first?.callId === "first" && second?.callId === "second" && audit && audit.sequence < first.sequence);
  assert.deepEqual(outcomeFields(first), factoryFailure);
  assert.equal(second.status, "skipped");
  assert.equal(jsonObject(second.result).code, "PREVIOUS_CALL_FAILED");
  assert.equal(jsonObject(second.result).failedCallId, "first");
  assert.deepEqual(rows.flatMap(row => row.type === "tool.start" ? [row.callId] : []), ["first"]);
  assert.deepEqual([disposals, factories, model.calls.length], [1, 1, 2]);
  assert.doesNotMatch(JSON.stringify([first, second, model.calls[1]]), /PRIVATE_FACTORY/);
  assert(end?.type === "turn.end" && end.status === "completed");
});

for (const mode of ["stop", "audit"] as const) test(`factory rejection does not override a binding ${mode} boundary`, { timeout: testGuardMs }, async t => {
  const model = modelFixture(t), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = await conversationFixture(t, {
    fixtureOperations: [{ name: "lookup", description: "Synthetic read", parameters: noArguments, resultSchema: { type: "number" },
      invoke() { assert.fail("Tool must not execute"); } }],
    configureServices: () => ({ broken: { description: "Synthetic unavailable service", audits: { "fixture.request": event("Attempted construction.", auditPayload({ invalid: number }, ["invalid"])) }, async clientFactory(audit: AuditCallback) {
      entered.resolve(); await release.promise;
      if (mode === "audit") await assert.rejects(audit({ event: "fixture.request", payload: { invalid: Infinity } }), code("INVALID_ARGUMENT"));
      throw new Error(factoryDetail);
    } } }),
  });
  t.after(() => release.resolve());
  model.reply = () => requestRead();
  const { runId } = await send(f.runner, { text: "Read" });
  await entered.promise;
  try { if (mode === "stop") await stop(f.runner, { runId }); } finally { release.resolve(); }
  const view = await until(f.runner, runId, v => v.status === "idle"), end = view.messages.at(-1), response = view.messages.find(isToolResult);
  assert(end?.type === "turn.end");
  if (mode === "stop") assert.equal(end.status, "stopped");
  else assert(end.status === "failed" && end.errorCode === "RECORDING_FAILED");
  assert(response?.status === "failed");
  assert.equal(jsonObject(response.result).code, mode === "stop" ? "RESULT_UNAVAILABLE" : "RECORDING_FAILED");
  const rows = await conversationRows(f.recordDirectory, runId);
  const diagnostic = rows.find(row => row.type === "runner.log" && jsonObject(row.payload).message === factoryDetail);
  assert(diagnostic && diagnostic.sequence < response.sequence);
  assert.equal(model.calls.length, 1);
  assert.doesNotMatch(JSON.stringify([response, end, model.calls]), /PRIVATE_FACTORY|Tool dependencies are temporarily unavailable/);
});

for (const mode of ["factory and cleanup", "validation and cleanup", "validation only"] as const) test(`binding ${mode} failure keeps diagnostics private`, async t => {
  const model = modelFixture(t), cleanupDetail = "PRIVATE_BINDING_DISPOSAL_DETAIL";
  let disposals = 0;
  const f = await conversationFixture(t, {
    fixtureOperations: [{ name: "lookup", description: "Synthetic read", parameters: noArguments, resultSchema: { type: "number" },
      invoke() { assert.fail("Tool must not execute"); } }],
    configureServices: () => ({
      earlier: { description: "Synthetic acquired client", audits: {}, async clientFactory() {
        return { async [Symbol.asyncDispose]() { disposals++; if (mode !== "validation only") throw new Error(cleanupDetail); } };
      } },
      broken: { description: "Synthetic unavailable or invalid client", audits: {}, async clientFactory() {
        if (mode === "factory and cleanup") throw new Error(factoryDetail);
        return new Date(0); // Creation succeeds; the returned client fails the plain-object check.
      } },
    }),
  });
  model.reply = () => requestRead();
  const { runId } = await send(f.runner, { text: "Read" });
  const view = await until(f.runner, runId, v => v.status === "idle"), end = view.messages.at(-1), response = view.messages.find(isToolResult);
  assert(end?.type === "turn.end" && end.status === "failed" && response?.status === "failed");
  const expected = mode === "validation only" ? "MODEL_FAILED" : "RECORDING_FAILED";
  assert.equal(end.errorCode, expected);
  assert.equal(jsonObject(response.result).code, expected);
  const rows = await conversationRows(f.recordDirectory, runId);
  const diagnostics = rows.flatMap(row => row.type === "runner.log" && row.sequence < response.sequence ? [jsonObject(row.payload)] : []);
  if (mode === "validation only") assert.equal(diagnostics.length, 1);
  else {
    assert.equal(diagnostics.length, 2);
    assert.equal(diagnostics[0].message, "Client disposal failed.");
    assert.ok(JSON.stringify(diagnostics[0]).includes(cleanupDetail));
  }
  const cause = diagnostics.at(-1)!;
  if (mode === "factory and cleanup") assert.equal(cause.message, factoryDetail);
  else assert.equal(cause.code, "INVALID_ARGUMENT");
  assert.deepEqual([disposals, model.calls.length], [1, 1]);
  assert.doesNotMatch(JSON.stringify([response, end, model.calls]), /PRIVATE_FACTORY|PRIVATE_BINDING|Tool dependencies are temporarily unavailable/);
});

test("tool result getters and thenable-shaped JSON are rejected without executing them", async t => {
  let getters = 0, calls = 0;
  const model = modelFixture(t);
  const f = await conversationFixture(t, { configureServices: () => ({ fixture: {
    description: "Synthetic result capture", audits: {}, operations: { lookup: operation("read", "Read", noArguments, { type: "number" }) },
    async clientFactory() { return { lookup() {
      calls++;
      const value = { status: "completed", result: 1 }, settled = Promise.resolve(value);
      Object.defineProperty(value, "then", { enumerable: true, get() { getters++; throw new Error("getter"); } });
      return settled;
    } }; },
  } }) });
  model.reply = () => model.calls.length === 1 ? requestRead() : answer();
  const { runId } = await send(f.runner, { text: "A" });
  const view = await until(f.runner, runId, v => v.status === "idle");
  assert.deepEqual([calls, getters], [1, 0]);
  const response = view.messages.find(isToolResult);
  assert(response?.status === "failed"); assert.equal(jsonObject(response.result).code, "CODE_SCRIPT");
});

for (const change of ["invalid-reference", "same-size-content", "replacement"] as const) test(`owned file integrity detects external ${change} changes`, async t => {
  const model = modelFixture(t), f = await conversationFixture(t), { runId } = await send(f.runner, { text: "A" });
  await until(f.runner, runId, v => v.status === "idle" && v.messages.length === 2);
  const path = join(f.recordDirectory, "conversations", `${runId}.jsonl`), bytes = await readFile(path);
  if (change !== "replacement") {
    // Chat audit no longer duplicates the prompt; only the invalid reference should fail independent replay.
    const corrupt = Buffer.from(change === "invalid-reference"
      ? bytes.toString().replace('"turnSequence":2', '"turnSequence":1')
      : bytes.toString().replace('"message":"A"', '"message":"X"'));
    assert.notDeepEqual(corrupt, bytes); assert.equal(corrupt.length, bytes.length);
    await writeFile(path, corrupt);
  }
  else { const replacement = join(f.recordDirectory, "conversations", ".replacement"); await writeFile(replacement, bytes, { mode: 0o600 }); await rename(replacement, path); }
  if (change === "invalid-reference") await assert.rejects(snapshot(f.runner, runId), code("INVALID_DATA"));
  else {
    const observed = await snapshot(f.runner, runId);
    assert.equal(observed.status, "idle", "a new reader binds the current safe inode independently");
    assert.deepEqual(observed.messages.filter(row => row.type === "turn.user").map(row => row.message), [change === "replacement" ? "A" : "X"]);
  }
  const replaced = await readFile(path);
  await assert.rejects(send(f.runner, { runId, text: "B" }), code("IO_FAILED"));
  assert.deepEqual(await readFile(path), replaced); assert.equal(model.calls.length, 1);
});

test("stalled next() can be returned explicitly and initial-read updates are not missed", async t => {
  modelFixture(t); const f = await conversationFixture(t), { runId } = await send(f.runner, { text: "A" });
  await until(f.runner, runId, v => v.status === "idle" && v.messages.length === 2);
  const iterator = subscribe(f.runner, { runId, signal: new AbortController().signal })[Symbol.asyncIterator]();
  for (let i = 0; i < (await conversationRows(f.recordDirectory, runId)).length; i++) await iterator.next();
  const pending = iterator.next(); await tick(); await iterator.return!(); assert.equal((await pending).done, true);
  const other = createConversationRunner(f.options), firstRead = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const open = io.open; let held = false;
  const mock = t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    const handle = await open(...args);
    if (!held && String(args[0]).endsWith(`${runId}.jsonl`)) { held = true; firstRead.resolve(); await release.promise; }
    return handle;
  });
  const reader = subscribe(other, { runId, signal: new AbortController().signal })[Symbol.asyncIterator]();
  const initial = reader.next(); await firstRead.promise; release.resolve(); await initial; await reader.return!(); mock.mock.restore();
  // Both instances read files independently; watch setup precedes the shared initial replay.
  const local = subscribe(f.runner, { runId, signal: new AbortController().signal })[Symbol.asyncIterator]();
  const read = local.next(); await send(f.runner, { runId, text: "B" }); const first = await read; assert.ok(!first.done);
  let sawB = first.value.type === "turn.user" && first.value.message === "B";
  while (!sawB) { const next = await local.next(); assert.ok(!next.done); sawB = next.value.type === "turn.user" && next.value.message === "B"; }
  await local.return!(); await until(f.runner, runId, v => v.status === "idle" && v.messages.length === 4);
  assert.ok((await readFile(join(f.recordDirectory, "conversations", `${runId}.jsonl`), "utf8")).includes('"message":"B"'));
});
