import assert from "node:assert/strict";
import test from "node:test";
import { ConversationExecution } from "../../conversation/execute.ts";
import { RunnerError } from "../../index.ts";
import { event } from "../fixtures/audit-events.ts";
import { jsonObject } from "../record-view.ts";
import { conversationFixture, conversationRows, modelFixture, until } from "./fixtures.ts";

for (const fault of ["extra-field", "getter", "omitted payload"] as const) test(`main Conversation audit rejects a ${fault} before saving the model record`, async t => {
  const model = modelFixture(t);
  const forward = ConversationExecution.prototype.audit;
  let injected = false, getterReads = 0;
  t.mock.method(ConversationExecution.prototype, "audit", function (this: ConversationExecution, ...args: Parameters<typeof forward>) {
    const [service, entry] = args;
    if (service === "chat" && entry.event === "chat.request") {
      injected = true;
      const invalid = fault === "extra-field" ? { ...entry, callId: "forged" }
        : fault === "omitted payload" ? { event: entry.event }
        : { event: entry.event, get payload(): never { getterReads++; throw new Error("must not execute"); } };
      return forward.call(this, service, invalid);
    }
    return Reflect.apply(forward, this, args);
  });
  const { runner, recordDirectory } = await conversationFixture(t);
  const handle = await runner.createConversation();
  await handle.sendMessage({ text: "synthetic message" });
  await until(runner, handle.conversationId, state => state.status === "idle");
  const rows = await conversationRows(recordDirectory, handle.conversationId);
  assert.equal(model.calls.length, 1);
  assert.equal(injected, true); assert.equal(getterReads, 0);
  assert.equal(rows.some(row => row.type === "service.audit" && row.service === "chat"), false);
  assert.ok(rows.some(row => (row.type === "turn.end" && row.status === "failed") && row.errorCode === "RECORDING_FAILED"));
});

const auxiliaryPayloads = [
  ["omitted", {}],
  ["undefined", { payload: undefined }],
  ["empty object", { payload: {} }],
  ["nested object", { payload: { callId: "aux", nested: [null, { answer: -0 }] } }],
] as const;

for (const [name, fields] of auxiliaryPayloads) test(`Conversation records a declared event with or without a payload (${name})`, async t => {
  modelFixture(t);
  const forward = ConversationExecution.prototype.audit;
  t.mock.method(ConversationExecution.prototype, "audit", async function (this: ConversationExecution, ...args: Parameters<typeof forward>) {
    if (args[0] === "chat" && args[1].event === "chat.request") {
      await forward.call(this, "receipts", { event: "fixture.response", ...fields });
    }
    return Reflect.apply(forward, this, args);
  });
  const payload = "payload" in fields ? fields.payload : undefined;
  const { runner, recordDirectory } = await conversationFixture(t, { configureServices: () => ({ receipts: {
    description: "Synthetic evidence source",
    audits: { "fixture.response": payload === undefined ? { description: "Recorded a marker." } : event("Recorded test data.", { const: payload }) },
    async clientFactory() { return {}; },
  } }) });
  const handle = await runner.createConversation();
  await handle.sendMessage({ text: "synthetic message" });
  await until(runner, handle.conversationId, state => state.status === "idle");
  const rows = await conversationRows(recordDirectory, handle.conversationId);
  const auxiliary = rows.filter(row => row.type === "service.audit").filter(row => row.service !== "chat"), terminal = rows.at(-1);
  assert.equal(auxiliary.length, 1); assert.equal(auxiliary[0].event, "fixture.response");
  assert.equal(Object.hasOwn(auxiliary[0], "payload"), payload !== undefined);
  assert.deepEqual(auxiliary[0].payload, payload);
  assert.ok(terminal?.type === "turn.end" && terminal.status === "completed");
  const chat = rows.filter(row => row.type === "service.audit").filter(row => row.service === "chat");
  assert.deepEqual(chat.map(row => row.event), ["chat.request", "chat.response"]);
  assert.deepEqual(Object.keys(jsonObject(chat[0].payload)).sort(), ["callId", "instructionsSha256", "model", "provider", "timeoutMs", "toolsSha256"]);
  assert.deepEqual(Object.keys(jsonObject(chat[1].payload)).sort(), ["callId", "elapsedMs", "status", "tokenUsage"]);
  assert.equal((await handle.getSummary()).runCount, 1);
});

for (const [name, response] of [["missing status", {}], ["null status", { status: null }], ["array status", { status: [] }], ["numeric status", { status: 0 }]] as const) {
  test(`malformed main response (${name}) reports a contextual append error`, async t => {
    modelFixture(t);
    const forward = ConversationExecution.prototype.audit;
    let error: unknown, aborted = false, turnSequence: number | undefined;
    t.mock.method(ConversationExecution.prototype, "audit", async function (this: ConversationExecution, ...args: Parameters<typeof forward>) {
      if (args[0] !== "chat" || args[1].event !== "chat.response") return Reflect.apply(forward, this, args);
      turnSequence = this.turnSequence;
      this.controller.signal.addEventListener("abort", () => { aborted = true; }, { once: true });
      try {
        const original = args[1].payload;
        assert.ok(original && typeof original === "object" && "callId" in original && "elapsedMs" in original);
        return await forward.call(this, "chat", { event: "chat.response", payload: {
          callId: original.callId, elapsedMs: original.elapsedMs, ...response,
        } });
      } catch (cause) { error = cause; throw cause; }
    });
    const { runner, recordDirectory } = await conversationFixture(t);
    const handle = await runner.createConversation();
    await handle.sendMessage({ text: "synthetic message" });
    await until(runner, handle.conversationId, state => state.status === "idle");
    assert.ok(turnSequence && RunnerError.is(error));
    assert.equal(error.code, "INVALID_ARGUMENT"); assert.equal(error.phase, "conversation.append");
    assert.equal(error.conversationId, handle.conversationId); assert.equal(error.turnSequence, turnSequence);
    assert.equal(aborted, true);
    const rows = await conversationRows(recordDirectory, handle.conversationId), terminal = rows.at(-1);
    const chat = rows.filter(row => row.type === "service.audit").filter(row => row.service === "chat");
    assert.deepEqual(chat.map(row => row.event), ["chat.request"]);
    assert.equal(rows.some(row => row.type === "turn.assistant"), false);
    assert.ok(terminal?.type === "turn.end" && terminal.status === "failed" && terminal.errorCode === "RECORDING_FAILED");
    assert.equal((await handle.getSummary()).runCount, 1);
  });
}
