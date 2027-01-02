import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { ChatRequest, ChatResult } from "@lychee-tools/contract";
import { chatTesting, chatToolsSha256 } from "../fixtures/chat.ts";
import { testGuardMs } from "../hang-guard.ts";
import { conversationFixture, conversationRows } from "./fixtures.ts";

function installChat(t: TestContext, result: ChatResult, afterResolve = () => {}, acknowledgeResponse = true) {
  t.mock.method(chatTesting, "create", async (audit: Parameters<typeof chatTesting.create>[0]) => ({
    chat(request: ChatRequest) {
      const pending = Promise.withResolvers<ChatResult>();
      void (async () => {
        const callId = "model_call";
        await audit({ event: "chat.request", payload: { callId, provider: "synthetic", model: "fixture", timeoutMs: 3000,
          instructionsSha256: createHash("sha256").update(request.instructions).digest("hex"), toolsSha256: chatToolsSha256(request.tools) } });
        if (acknowledgeResponse) await audit({ event: "chat.response", payload: { callId, status: "completed", elapsedMs: 1 } });
        pending.resolve(result);
        queueMicrotask(afterResolve);
      })().catch(pending.reject);
      return pending.promise;
    },
  }));
}

for (const kind of ["assistant text", "write arguments"] as const) test(`primary Chat captures ${kind} before post-fulfillment mutation`, { timeout: testGuardMs }, async t => {
  const part = { type: "output_text" as const, text: "original answer", annotations: [] };
  const tool = { type: "function_call" as const, call_id: "proposed_write", name: "fixture_save", arguments: '{"text":"original argument"}' };
  const result: ChatResult = { status: "completed", output: kind === "assistant text"
    ? [{ type: "message", id: "assistant_message", role: "assistant", status: "completed", content: [part] }]
    : [tool] };
  installChat(t, result, () => {
    if (kind === "assistant text") part.text = "later answer";
    else tool.arguments = '{"text":"later argument"}';
  });
  let writes = 0;
  const { runner, recordDirectory } = await conversationFixture(t, { ledgerFile: undefined, fixtureOperations: [{
    name: "save", kind: "write", description: "Synthetic write requiring approval",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
    resultSchema: { type: "boolean" }, invoke() { writes++; return true; },
  }] });
  const handle = await runner.createConversation();
  await handle.sendMessage({ text: "synthetic message" });
  for await (const record of handle.subscribeRecords({ signal: AbortSignal.timeout(testGuardMs) })) {
    if (record.type === "turn.end" || kind === "write arguments" && record.type === "tool.request") break;
  }
  const rows = await conversationRows(recordDirectory, handle.conversationId);
  const audits = rows.filter(row => row.type === "service.audit").filter(row => row.service === "chat");
  assert.deepEqual(audits.map(row => row.event), ["chat.request", "chat.response"]);
  assert.equal(writes, 0);
  if (kind === "assistant text") {
    assert.equal(part.text, "later answer");
    assert.equal(rows.find(row => row.type === "turn.assistant")?.message, "original answer");
    const end = rows.at(-1);
    assert.ok(end?.type === "turn.end" && end.status === "completed");
  } else {
    assert.equal(tool.arguments, '{"text":"later argument"}');
    const request = rows.find(row => row.type === "tool.request");
    assert.ok(request && request.kind === "write" && request.callId === "proposed_write");
    assert.deepEqual(request.arguments, { text: "original argument" });
    assert.equal(rows.some(row => row.type === "tool.start" || row.type === "tool.decision"), false);
  }
});

for (const acknowledge of [true, false]) test(`unsafe Chat output with ${acknowledge ? "matching" : "missing"} response ACK`, { timeout: testGuardMs }, async t => {
  let reads = 0;
  const part = { type: "output_text" as const, get text() { reads++; return "not safe data"; }, annotations: [] };
  installChat(t, { status: "completed", output: [{ type: "message", id: "unsafe_message", role: "assistant", status: "completed", content: [part] }] },
    undefined, acknowledge);
  const { runner, recordDirectory } = await conversationFixture(t, { ledgerFile: undefined });
  const handle = await runner.createConversation();
  await handle.sendMessage({ text: "synthetic message" });
  for await (const record of handle.subscribeRecords({ signal: AbortSignal.timeout(testGuardMs) })) {
    if (record.type === "turn.end") break;
  }
  const rows = await conversationRows(recordDirectory, handle.conversationId), end = rows.at(-1);
  assert.equal(reads, 0);
  assert.equal(rows.some(row => row.type === "turn.assistant" || row.type === "tool.request"), false);
  assert.ok(end?.type === "turn.end" && end.status === "failed");
  assert.equal(end.errorCode, acknowledge ? "MODEL_FAILED" : "RECORDING_FAILED");
});
