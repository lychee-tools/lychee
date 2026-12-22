/** New turns use no automatic time context; recorded snapshots remain replayable. */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createConversationRunner } from "../../index.ts";
import { conversationFixture, conversationRows, injectedOptions, modelFixture, until } from "./fixtures.ts";
import { emptyLlmUsage } from "../fixtures/usage.ts";
import { hangGuardMs } from "../hang-guard.ts";

test("clock is rejected as an unknown ConversationRunner option", async t => {
  const f = await conversationFixture(t);
  const options = injectedOptions(f.options);
  const clock = { capture() { assert.fail("clock must not be called"); } };
  for (const value of [clock, undefined]) {
    const invalidOptions = { ...options, clock: value };
    assert.throws(() => createConversationRunner(invalidOptions), { code: "INVALID_ARGUMENT" });
  }
});

test("new turns store no time snapshot and send no time developer message", async t => {
  const model = modelFixture(t);
  const f = await conversationFixture(t);
  const conversation = await f.runner.createConversation();
  const { conversationId } = conversation;
  await conversation.sendMessage({ text: "New input" });
  await until(f.runner, conversationId, v => v.status === "idle" && v.messages.some(row => row.type === "turn.assistant"));
  const starts = (await conversationRows(f.recordDirectory, conversationId)).filter(row => row.type === "turn.start");
  assert.equal(starts.length, 1);
  assert.equal(Object.hasOwn(starts[0], "time"), false);
  assert.equal(model.calls.length, 1);
  assert.equal(model.calls[0].native.instructions, f.options.instructions);
  assert.deepEqual(model.calls[0].native.input, [{ role: "user", content: "New input" }]);
});

test("historical time snapshots survive reading, rebuilding, summarizing and model replay", async t => {
  const model = modelFixture(t);
  const { recordDirectory, runner } = await conversationFixture(t, { configureServices: () => ({}) });
  const conversationId = "r00000001";
  const fixture = new URL("../../conformance/cases/conversation-record/accept-turn-with-time-known-zone/tree/conversations/r00000001.jsonl", import.meta.url);
  // The conformance fixture exercises the minimal Chat protocol. Supply the scripted
  // Service's own fields for this public rebuild test without changing that shared fixture.
  const saved = (await readFile(fixture, "utf8"))
    .replace('"payload":{"callId":"m1"}', '"payload":' + JSON.stringify({ callId: "m1", provider: "synthetic", model: "fixture",
      timeoutMs: 100, instructionsSha256: "a".repeat(64), toolsSha256: "b".repeat(64) }))
    .replace('"status":"completed"}}', '"status":"completed","elapsedMs":1}}');
  const expectedRecords = saved.trimEnd().split("\n").map(line => JSON.parse(line));
  const directory = join(recordDirectory, "conversations"), path = join(directory, `${conversationId}.jsonl`);
  await mkdir(recordDirectory, { mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  await writeFile(path, saved, { mode: 0o600 });

  const conversation = await runner.getConversation({ conversationId });
  assert.ok(conversation);
  const records: unknown[] = [];
  for await (const record of conversation.subscribeRecords({ signal: AbortSignal.timeout(hangGuardMs) })) {
    records.push(structuredClone(record));
    if (records.length === expectedRecords.length) break;
  }
  assert.deepEqual(records, expectedRecords);

  await runner.rebuildConversationResults();
  const summary = await conversation.getSummary();
  const chat = emptyLlmUsage();
  chat.tokenUsage.requests = 1;
  chat.tokenUsage.incompleteRequests = 1;
  assert.equal(summary.runCount, 1);
  assert.deepEqual(structuredClone(summary.latestResult), {
    type: "run.result", conversationId, turnSequence: 2, status: "completed",
    startedAt: "2026-01-01T00:00:03.000Z", endedAt: "2026-01-01T00:00:07.000Z",
    summary: { chat },
  });
  assert.deepEqual(summary.results, [summary.latestResult]);
  assert.equal(await readFile(path, "utf8"), saved);

  await conversation.sendMessage({ text: "Follow-up" });
  await until(runner, conversationId, v => v.status === "idle" && v.messages.filter(row => row.type === "turn.assistant").length === 2);
  assert.equal(model.calls.length, 1);
  assert.deepEqual(model.calls[0].native.input, [
    {
      role: "developer",
      content: "Current input time context (applies only to the following user message):\n"
        + '{"inputSequence":2,"inputReceivedAt":"2026-01-01T00:00:02.000Z","capturedAt":"2026-01-01T00:00:05.000Z",'
        + '"timeZone":"America/Los_Angeles","timeZoneSource":"host","inputLocalDate":"2025-12-31","capturedLocalDate":"2025-12-31"}',
    },
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi" },
    { role: "user", content: "Follow-up" },
  ]);
  assert.ok((await readFile(path, "utf8")).startsWith(saved));
});
