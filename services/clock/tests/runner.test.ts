import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createService, type ChatModel } from "@lychee-tools/contract";
import { createConversationRunner, createJobRunner } from "@lychee-tools/runner";
import { createClockService, type ClockSnapshot } from "@lychee-tools/service-clock";

const utc = "2026-07-02T07:00:00.000Z";
const timeZone = "America/Los_Angeles";
const snapshot = {
  utc, timeZone, utcOffset: "-07:00", localDate: "2026-07-02", localTime: "00:00:00", weekday: "Thursday",
} satisfies ClockSnapshot;
const createClock = () => createClockService({ timeZone });

async function records(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "lychee-service-clock-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("a Job calls the Clock Service by its registration name", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(utc) });
  const runner = createJobRunner({ recordDirectory: await records(t), services: { clock: createClock() } });
  let observed: ClockSnapshot | undefined;
  const result = await runner.run({
    jobId: "read-clock",
    async execute({ clock }) { observed = await clock.now({}); },
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(observed, snapshot);
  assert.deepEqual(Object.keys(result.summary), []);
});

test("ConversationRunner calls the registered Clock Service through run_code", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(utc) });
  const toolCallId = "read-clock";
  let calls = 0;
  const chatService = createService({
    description: "Synthetic chat model for Clock Service integration",
    audits: {
      "chat.request": { description: "Started a scripted call.", payloadSchema: {
        type: "object", properties: { callId: { type: "string" } }, required: ["callId"],
      } },
      "chat.response": { description: "Completed a scripted call.", payloadSchema: {
        type: "object", properties: { callId: { type: "string" }, status: { const: "completed" } }, required: ["callId", "status"],
      } },
    },
    async clientFactory(audit): Promise<ChatModel> {
      return {
        async chat(request) {
          const callId = `model-${++calls}`;
          await audit({ event: "chat.request", payload: { callId } });
          await audit({ event: "chat.response", payload: { callId, status: "completed" } });
          if (calls === 1) {
            const tool = request.tools.find(tool => tool.name === "run_code");
            assert.ok(tool);
            assert.match(tool.description, /host-configured reference zone/);
            return { status: "completed", output: [{
              type: "function_call", name: "run_code", call_id: toolCallId,
              arguments: JSON.stringify({ title: "Read reference time", code: "return await clock.now({});" }),
            }] };
          }
          const output = request.input.find(item => item.type === "function_call_output" && item.call_id === toolCallId);
          assert.ok(output?.type === "function_call_output");
          return { status: "completed", output: [{
            type: "message", id: "answer", role: "assistant", content: [{ type: "output_text", text: "Read the reference time." }],
          }] };
        },
      };
    },
  });

  const runner = createConversationRunner({
    recordDirectory: await records(t), instructions: "Use the clock to check the reference time.",
    services: { chat: chatService, clock: createClock() },
  });
  const conversation = await runner.createConversation();
  await conversation.sendMessage({ text: "What is the reference time?" });
  let ended, response;
  for await (const record of conversation.subscribeRecords({ signal: AbortSignal.timeout(30_000) })) {
    if (record.type === "tool.response" && record.callId === toolCallId) response = record;
    if (record.type === "turn.end") {
      ended = record;
      break;
    }
  }
  // Wait behind terminal finalization in the conversation's queue before removing its directory.
  await conversation.stop();
  assert.equal(response?.status, "completed");
  assert.deepEqual(structuredClone(response?.result), { value: snapshot, output: [] });
  assert.equal(ended?.status, "completed");
  assert.equal(calls, 2);
});
