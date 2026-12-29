import { operation } from "./conversation/operation-fixtures.ts";
import { boolean, event, object, payload as auditPayload } from "./fixtures/audit-events.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { hangGuardMs } from "./hang-guard.ts";
import type { AuditCallback, JsonValue } from "@lychee-tools/contract";
import { createJobRunner, createConversationReader, createConversationRunner, rebuildConversationResults } from "../index.ts";
import { conversationTesting } from "../conversation/runner.ts";
import { conversationFixture, conversationRows, modelFixture, noArguments, requestRead, stage2Services } from "./conversation/fixtures.ts";
import { createChatService } from "./fixtures/chat.ts";
import { observeThroughTurnEnd } from "./conversation/observe.ts";

const at = "2026-01-01T00:00:00.000Z", conversationId = "synthetic", jobId = "audit-shape", service = "sink";
const nonObjects = { array: [null, 0], string: "synthetic", number: 0, boolean: false, null: null };

for (const [name, payload] of Object.entries(nonObjects)) {
  test(`audit, Job log and tool log reject a live ${name} payload as a recording failure`, async t => {
    const f = await conversationFixture(t, { ledgerFile: undefined });
    const model = modelFixture(t);
    model.reply = () => requestRead("call-sink", "sink.send");
    let rejections = 0;
    const sink = { description: "Synthetic audit producer", audits: { "sink.request": event("Attempted a synthetic request.", auditPayload({ value: boolean }, ["value"])) }, operations: { send: operation("read", "Send", noArguments, { type: "boolean" }) }, async clientFactory(audit: AuditCallback) {
      return { async send() {
        // Exercise the runtime boundary as an untyped caller would; both callers catch the ACK rejection.
        await assert.rejects(Reflect.apply(audit, undefined, [{ event: "sink.request", payload }]), { code: "INVALID_ARGUMENT" });
        rejections++; return true;
      }, async [Symbol.asyncDispose]() {} };
    } };
    const jobs = createJobRunner({ recordDirectory: f.recordDirectory, services: { sink } });
    const job = await jobs.run({ jobId, async execute({ sink }, logger) {
      await sink.send();
      await assert.rejects(Reflect.apply(logger.error, undefined, ["synthetic log", payload as never]), { code: "INVALID_ARGUMENT" });
    } });
    assert.equal(job.status, "failed"); assert.equal(job.errorCode, "RECORDING_FAILED");
    const jobRows = await Array.fromAsync(jobs.subscribeRecords({ runId: job.runId, signal: AbortSignal.timeout(hangGuardMs) }));
    assert.equal(jobRows.at(-1)?.type, "job.end");
    assert(!jobRows.some(row => row.type === "service.audit"));
    assert(!jobRows.some(row => row.type === "job.log"));

    const conversations = createConversationRunner({ recordDirectory: f.recordDirectory, instructions: "Synthetic test",
      services: { chat: createChatService(), sink },
    });
    const handle = await conversations.createConversation();
    await handle.sendMessage({ text: "Invoke the synthetic tool" });
    await observeThroughTurnEnd(handle);
    await conversationTesting.flush(f.recordDirectory, handle.conversationId);
    const rows = await conversationRows(f.recordDirectory, handle.conversationId), end = rows.at(-1);
    assert.ok(end?.type === "turn.end" && end.status === "failed" && end.errorCode === "RECORDING_FAILED");
    assert(!rows.some(row => row.type === "service.audit" && row.service === service));
    assert.equal(rejections, 2);
    assert.equal(model.calls.length, 1);
  });
}

const storedPayloads = [
  ...Object.entries(nonObjects).map(([name, payload]) => ({ name, fields: { payload }, valid: false })),
  { name: "omitted", fields: {}, valid: true },
  { name: "empty object", fields: { payload: {} }, valid: true },
  { name: "nested object", fields: { payload: { nested: [null, { enabled: false }] } }, valid: true },
];
for (const { name, fields, valid } of storedPayloads) {
  test(`both Runners ${valid ? "accept" : "reject"} a stored ${name} payload on subscription and rebuild`, async t => {
    const { recordDirectory } = await conversationFixture(t, { ledgerFile: undefined });
    const jobPath = join(recordDirectory, "jobs", jobId, `${conversationId}.jsonl`), convPath = join(recordDirectory, "conversations", `${conversationId}.jsonl`);
    const audited = { type: "service.audit", service, event: "synthetic.event", ...fields };
    const job = encode({ runId: conversationId }, [{ type: "job.start", jobId }, audited, { type: "job.end", status: "completed" }]);
    const conversation = encode({ conversationId: conversationId }, [{ type: "conversation.info" }, { type: "turn.user", message: "Synthetic turn" },
      { type: "turn.start", turnSequence: 2, instructions: "Synthetic test" }, audited,
      { type: "turn.end", status: "stopped", turnSequence: 2 }]);
    await mkdir(join(recordDirectory, "jobs", jobId), { recursive: true, mode: 0o700 });
    await mkdir(join(recordDirectory, "conversations"), { mode: 0o700 });
    await writeFile(jobPath, job, { mode: 0o600 });
    await writeFile(convPath, conversation, { mode: 0o600 });

    const audits = { "synthetic.event": !Object.hasOwn(fields, "payload") ? { description: "Recorded a marker." }
      : event("Recorded the fixture payload.", name === "nested object"
        ? { type: "object", properties: { nested: { const: [null, { enabled: false }] } }, required: ["nested"], additionalProperties: false }
        : { type: "object", additionalProperties: false }) };
    const jobs = createJobRunner({ recordDirectory, services: { sink: { description: "Synthetic historical source", audits,
      async clientFactory(audit: AuditCallback) { void audit; return { async [Symbol.asyncDispose]() {} }; },
    } } });
    const reader = createConversationReader({ recordDirectory });
    const handle = await reader.getConversation({ conversationId: conversationId }); assert(handle);
    const signal = AbortSignal.timeout(hangGuardMs);
    const jobRecords = jobs.subscribeRecords({ runId: conversationId, signal });
    // Register the source so failure tests the record envelope, not the unknown-source guard.
    const rebuild = () => rebuildConversationResults({ recordDirectory, services: { sink: { audits } } });
    if (valid) {
      const observedJob = await Array.fromAsync(jobRecords);
      assert.equal(observedJob.at(-1)?.type, "job.end");
      assert.equal(observedJob.filter(row => row.type === "service.audit").length, 1);
      const observedConversation = await observeThroughTurnEnd(handle);
      assert.equal(observedConversation.filter(row => row.type === "service.audit").length, 1);
      await jobs.rebuildJobResults();
      await rebuild();
    } else {
      await assert.rejects(Array.fromAsync(jobRecords), { code: "INVALID_DATA" });
      await assert.rejects(observeThroughTurnEnd(handle), { code: "INVALID_DATA" });
      await assert.rejects(jobs.rebuildJobResults(), { code: "INVALID_DATA" });
      await assert.rejects(rebuild(), { code: "INVALID_DATA" });
    }
    assert.equal(await readFile(jobPath, "utf8"), job);
    assert.equal(await readFile(convPath, "utf8"), conversation);
  });
}

const conversationPrefix = [{ type: "conversation.info" }, { type: "turn.user", message: "Synthetic turn" }, { type: "turn.start", turnSequence: 2, instructions: "Synthetic test" }];
const modelResponse = { type: "service.audit", service: "chat", event: "chat.response", payload: { callId: "model-1", elapsedMs: 1, status: "completed" } };
const toolRequest = { type: "tool.request", callId: "call-1", name: "t", arguments: {}, kind: "read" };
const conversationEnd = { type: "turn.end", status: "stopped", turnSequence: 2 };
/** Writes one raw Job or Conversation history and returns the public readers over it. */
async function stored(t: TestContext, kind: "job" | "conversation", rows: object[]) {
  const { recordDirectory } = await conversationFixture(t, { ledgerFile: undefined });
  if (kind === "job") {
    await mkdir(join(recordDirectory, "jobs", jobId), { recursive: true, mode: 0o700 });
    await writeFile(join(recordDirectory, "jobs", jobId, `${conversationId}.jsonl`), encode({ runId: conversationId }, [{ type: "job.start", jobId }, ...rows, { type: "job.end", status: "completed" }]), { mode: 0o600 });
    const jobs = createJobRunner({ recordDirectory, services: {} });
    return { subscribe: async () => {
      const rows = await Array.fromAsync(jobs.subscribeRecords({ runId: conversationId, signal: AbortSignal.timeout(hangGuardMs) }));
      assert.equal(rows.at(-1)?.type, "job.end");
      return rows;
    }, rebuild: () => jobs.rebuildJobResults() };
  }
  await mkdir(join(recordDirectory, "conversations"), { recursive: true, mode: 0o700 });
  await writeFile(join(recordDirectory, "conversations", `${conversationId}.jsonl`), encode({ conversationId: conversationId }, [...conversationPrefix, ...rows, conversationEnd]), { mode: 0o600 });
  const reader = createConversationReader({ recordDirectory }), handle = await reader.getConversation({ conversationId: conversationId }); assert(handle);
  return { subscribe: () => observeThroughTurnEnd(handle), rebuild: () => rebuildConversationResults({ recordDirectory, services: stage2Services }) };
}
const storedLogs: [string, "job" | "conversation", (payload: unknown) => object[]][] = [
  ["Job job.log", "job", payload => [{ type: "job.log", level: "info", event: "synthetic", payload }]],
  ["Job runner.log", "job", payload => [{ type: "runner.log", level: "error", event: "synthetic", payload }]],
  ["Conversation runner.log", "conversation", payload => [{ type: "runner.log", level: "error", event: "synthetic", payload }]],
  ["Conversation tool.log", "conversation", payload => [modelResponse, toolRequest, { type: "tool.log", level: "info", callId: "call-1", event: "synthetic", payload }, { type: "tool.response", callId: "call-1", status: "completed", result: true }]],
];
for (const [label, kind, rows] of storedLogs) {
  test(`stored ${label} accepts an object payload and rejects every non-object payload in subscription and rebuild`, async t => {
    const good = await stored(t, kind, rows({ ok: true })); await good.subscribe(); await good.rebuild();
    for (const [name, payload] of Object.entries(nonObjects)) {
      const bad = await stored(t, kind, rows(payload));
      await assert.rejects(bad.subscribe(), { code: "INVALID_DATA" }, `${label} ${name}`); await assert.rejects(bad.rebuild(), { code: "INVALID_DATA" }, `${label} ${name} rebuild`);
    }
  });
}
for (const [name, rows] of [
  ["a callId that was never requested", [modelResponse, { type: "tool.log", level: "info", callId: "ghost", event: "synthetic" }]],
  ["a callId whose tool call is already closed", [modelResponse, toolRequest, { type: "tool.response", callId: "call-1", status: "completed", result: true }, { type: "tool.log", level: "info", callId: "call-1", event: "synthetic" }]],
] as const) test(`stored Conversation tool.log with ${name} is invalid history`, async t => {
  const control = await stored(t, "conversation", [modelResponse, toolRequest, { type: "tool.log", level: "info", callId: "call-1", event: "synthetic" }, { type: "tool.response", callId: "call-1", status: "completed", result: true }]);
  await control.subscribe(); await control.rebuild();
  const bad = await stored(t, "conversation", [...rows]);
  await assert.rejects(bad.subscribe(), { code: "INVALID_DATA" }); await assert.rejects(bad.rebuild(), { code: "INVALID_DATA" });
});

test("audit and Job log share the same deep safe-object capture boundary", async t => {
  let payload: Record<string, JsonValue> = { value: true };
  for (let i = 0; i < 140; i++) payload = { nested: payload };
  const f = await conversationFixture(t, { ledgerFile: undefined }), model = modelFixture(t);
  model.reply = () => requestRead("deep-call", "sink.deep");
  const sink = { description: "Deep shared payload", audits: { "sink.request": event("Recorded a deep synthetic request.", object) }, operations: { deep: operation("read", "Deep read", noArguments, { type: "boolean" }) }, async clientFactory(audit: AuditCallback) {
    return { async deep() { await audit({ event: "sink.request", payload }); return true; }, async [Symbol.asyncDispose]() {} };
  } };
  const jobs = createJobRunner({ recordDirectory: f.recordDirectory, services: { sink } });
  const job = await jobs.run({ jobId: "deep-shared", async execute({ sink }, logger) { await sink.deep(); await logger.info("deep Job log", payload); } });
  assert.equal(job.status, "completed");
  const conversations = createConversationRunner({ recordDirectory: f.recordDirectory, instructions: "Synthetic test", services: { chat: createChatService(), sink } });
  const handle = await conversations.createConversation(); await handle.sendMessage({ text: "deep" });
  await observeThroughTurnEnd(handle);
  await conversationTesting.flush(f.recordDirectory, handle.conversationId);
  const rows = await conversationRows(f.recordDirectory, handle.conversationId);
  assert(rows.some(row => row.type === "service.audit" && row.service === service));
  assert(rows.some(row => row.type === "tool.log" && row.level === "info"));
});

function encode(owner: { runId: string } | { conversationId: string }, rows: object[]): string {
  return rows.map((row, i) => JSON.stringify({ ...owner, at, sequence: i + 1, ...row }) + "\n").join("");
}
