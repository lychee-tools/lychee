/** Runtime admission, ACK and rebuild coverage for the Service audit contract. */
import assert from "node:assert/strict";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { AuditCallback, AuditEvents, ChatAuditEntry, ChatModel } from "@lychee-tools/contract";
import { createConversationReader, createConversationRunner, createJobRunner, rebuildConversationResults, rebuildJobResults, RunnerError } from "../index.ts";
import { conversationTesting } from "../conversation/runner.ts";
import { observeThroughTurnEnd } from "./conversation/observe.ts";
import { answer, conversationFixture, modelFixture, noArguments, requestRead } from "./conversation/fixtures.ts";
import { operation } from "./conversation/operation-fixtures.ts";
import { createChatService } from "./fixtures/chat.ts";
import { temporaryHistory } from "./fixtures/temporary-history.ts";
import { hangGuardMs } from "./hang-guard.ts";

const marker = { description: "Recorded a marker." };
const empty = { description: "Recorded an empty object.", payloadSchema: { type: "object", additionalProperties: false } } as const;
const meter = { description: "Observed a positive count.", payloadSchema: {
  type: "object", properties: { details: { $ref: "#/definitions/details" } }, required: ["details"], additionalProperties: false,
  definitions: { details: { type: "object", properties: { count: { type: "integer", minimum: 1 } }, required: ["count"], additionalProperties: false } },
} } as const;
const valid = { event: "measured", payload: { details: { count: 2 } } };
const privateValue = "PRIVATE_PAYLOAD_OR_SCHEMA";

test("registration and maintenance reject invalid audit definitions synchronously without reading getters or proxies", () => {
  let traps = 0, factories = 0;
  const trap = () => { traps++; throw new Error(privateValue); };
  const getter = Object.defineProperty({}, "audits", { enumerable: true, get: trap });
  const cyclic = { type: "object", properties: {} as Record<string, unknown> };
  cyclic.properties.cycle = cyclic;
  const invalid = [
    {},
    { audits: undefined }, { audits: null }, { audits: [] }, getter,
    Object.defineProperty({}, "audits", { value: {} }),
    { audits: new Proxy({}, { ownKeys: trap }) },
    { audits: Object.create({ inherited: marker }) },
    { audits: { [Symbol()]: marker } },
    { audits: { " ": marker } }, { audits: { "\ud800": marker } },
    { audits: { fact: undefined } }, { audits: { fact: { description: " " } } },
    { audits: { fact: { description: privateValue, payloadSchema: undefined } } },
    ...[true, [], { type: "string" }, { anyOf: [{ type: "object" }, { type: "number" }] },
      { type: "object", required: "x" }, { type: "object", [privateValue]: true },
      { type: "object", $schema: "https://json-schema.org/draft/2020-12/schema" },
      { type: "object", properties: { x: { $ref: "https://example.test/remote" } } },
      { type: "object", properties: { x: { $async: true } } },
      Object.defineProperty({ type: "object" }, "properties", { enumerable: true, get: trap }), cyclic,
    ].map(payloadSchema => ({ audits: { fact: { description: privateValue, payloadSchema } } })),
  ];
  const recordDirectory = "/synthetic/audit-validation", instructions = "Test";
  for (const fields of invalid) {
    const service = Object.defineProperties({ description: "Synthetic Service", async clientFactory() { factories++; return {}; } },
      Object.getOwnPropertyDescriptors(fields));
    const services = { source: service } as never;
    const chatServices = { chat: service } as never;
    const check = (cause: unknown) => RunnerError.is(cause) && cause.code === "INVALID_ARGUMENT" &&
      cause.phase === "audit.schema" && cause.cause === undefined && !JSON.stringify(cause.diagnostic).includes(privateValue);
    assert.throws(() => createJobRunner({ recordDirectory, services }), check);
    assert.throws(() => createConversationRunner({ recordDirectory, instructions, services: chatServices }), check);
    assert.throws(() => createConversationRunner({ recordDirectory, instructions, services: { chat: createChatService(), source: service } as never }), check);
    assert.throws(() => rebuildJobResults({ recordDirectory, services }), check);
    assert.throws(() => rebuildConversationResults({ recordDirectory, services }), check);
  }
  assert.equal(traps, 0); assert.equal(factories, 0);
});

const badEntries = [
  { event: "toString" }, { event: "only-other-source" }, { event: "marker", payload: {} },
  { event: "empty" }, { event: "empty", payload: undefined }, { event: "empty", payload: { unexpected: privateValue } },
  { event: "measured", payload: {} }, { event: "measured", payload: { details: { count: "2" } } },
  { event: "measured", payload: { details: { count: 0 } } },
];

test("Job validates by source on the persisted snapshot; caught rejections still fail recording", async t => {
  const { directory: recordDirectory } = await temporaryHistory(t);
  const schema = structuredClone(meter.payloadSchema);
  const source = { description: "Test meter", audits: { measured: { ...meter, payloadSchema: schema }, marker, empty },
    async clientFactory(audit: AuditCallback) { return { emit: audit }; } };
  const quiet = { description: "No events", audits: {}, clientFactory: source.clientFactory };
  const runner = createJobRunner({ recordDirectory, services: { source, quiet, other: {
    description: "Other source", audits: { "only-other-source": marker }, clientFactory: source.clientFactory,
  } } });
  // Mutate both the nested schema and the map after registration.
  (schema.definitions.details.properties.count as { minimum: number }).minimum = 100;
  Reflect.deleteProperty(source.audits, "measured");
  const successful = await runner.run({ jobId: "snapshot", async execute({ source }) {
    const entry = structuredClone(valid), ack = source.emit(entry);
    entry.payload.details.count = 0; entry.event = "swapped";
    await ack;
    await source.emit({ event: "marker" });
    await source.emit({ event: "empty", payload: {} });
  } });
  assert.equal(successful.status, "completed");
  const observed = await Array.fromAsync(runner.subscribeRecords({ runId: successful.runId, signal: AbortSignal.timeout(hangGuardMs) }));
  assert.deepEqual(observed.flatMap(row => row.type === "service.audit" ? [[row.event, row.payload]] : []),
    [["measured", valid.payload], ["marker", undefined], ["empty", {}]]);

  const failed = await runner.run({ jobId: "invalid", async execute({ source, quiet }) {
    for (const entry of badEntries) await assert.rejects(Reflect.apply(source.emit, undefined, [entry]), { code: "INVALID_ARGUMENT", phase: "audit.entry" });
    await assert.rejects(quiet.emit({ event: "marker" }), { code: "INVALID_ARGUMENT", phase: "audit.entry" });
  } });
  assert.equal(failed.status, "failed"); assert.equal(failed.errorCode, "RECORDING_FAILED");
  const raw = await readFile(join(recordDirectory, "jobs", "invalid", failed.runId + ".jsonl"), "utf8");
  assert.doesNotMatch(raw, /service\.audit|PRIVATE_PAYLOAD_OR_SCHEMA/);
});

test("Conversation detaches a tool Service's payload before queueing and rejects invalid ACKs without recording them", async t => {
  const model = modelFixture(t);
  model.reply = () => model.calls.length === 1 ? requestRead("read-meter", "meter.read") : answer();
  let rejected = 0;
  const audits: AuditEvents = { measured: meter, marker };
  const meterService = {
    description: "Test meter", audits, operations: { read: operation("read", "Read meter", noArguments, { type: "boolean" }) },
    async clientFactory(audit: AuditCallback) {
      return { async read() {
        const entry = structuredClone(valid), ack = audit(entry);
        entry.payload.details.count = 0; entry.event = "swapped";
        await ack;
        await assert.rejects(audit({ event: "marker", payload: { hidden: privateValue } }), { code: "INVALID_ARGUMENT", phase: "conversation.append" });
        rejected++;
        return true;
      } };
    },
  };
  const { runner, recordDirectory } = await conversationFixture(t, { configureServices: () => ({ meter: meterService }) });
  const handle = await runner.createConversation();
  await handle.sendMessage({ text: "Read a count." });
  const rows = await observeThroughTurnEnd(handle), terminal = rows.at(-1);
  assert(terminal?.type === "turn.end" && terminal.status === "failed" && terminal.errorCode === "RECORDING_FAILED");
  assert.deepEqual(rows.flatMap(row => row.type === "service.audit" && row.service === "meter" ? [[row.event, row.payload]] : []), [["measured", valid.payload]]);
  assert.equal(rejected, 1); assert.equal(model.calls.length, 1);
  assert.doesNotMatch(await readFile(join(recordDirectory, "conversations", handle.conversationId + ".jsonl"), "utf8"), /PRIVATE_PAYLOAD_OR_SCHEMA/);
});

test("primary Chat rejects a protocol-valid request that violates its source declaration, before provider work", async t => {
  const { recordDirectory } = await conversationFixture(t);
  const original = createChatService();
  let providerCalls = 0, rejected: unknown;
  const chat = { ...original, async clientFactory(audit: AuditCallback<ChatAuditEntry>): Promise<ChatModel> {
    return { async chat() {
      // The generic Chat envelope requires only callId for a request.
      const payload = { callId: "test", provider: privateValue };
      try { await audit({ event: "chat.request", payload }); }
      catch (cause) { rejected = cause; throw cause; }
      providerCalls++;
      return { status: "completed", output: [] };
    } };
  } };
  const runner = createConversationRunner({ recordDirectory, instructions: "Test", services: { chat } });
  const handle = await runner.createConversation();
  await handle.sendMessage({ text: "Test" });
  const rows = await observeThroughTurnEnd(handle), end = rows.at(-1);
  assert(end?.type === "turn.end" && end.status === "failed" && end.errorCode === "RECORDING_FAILED");
  assert(RunnerError.is(rejected));
  assert.equal(rejected.code, "INVALID_ARGUMENT"); assert.equal(rejected.phase, "conversation.append");
  assert.equal(providerCalls, 0); assert(!rows.some(row => row.type === "service.audit"));
  assert.doesNotMatch(await readFile(join(recordDirectory, "conversations", handle.conversationId + ".jsonl"), "utf8"), /PRIVATE_PAYLOAD_OR_SCHEMA/);
});

test("current Job and Conversation declarations gate rebuild, not raw replay or already published results", async t => {
  const model = modelFixture(t), f = await conversationFixture(t);
  const { recordDirectory } = f;
  const meterService = { description: "Test meter", audits: { measured: meter }, async clientFactory(emit: AuditCallback) { return { emit }; } };
  const jobs = createJobRunner({ recordDirectory, services: { meter: meterService } });
  const job = await jobs.run({ jobId: "meter", async execute({ meter }) { await meter.emit(valid); } });
  const handle = await f.runner.createConversation();
  await handle.sendMessage({ text: "Test" });
  await observeThroughTurnEnd(handle);
  await conversationTesting.flush(recordDirectory, handle.conversationId);
  await conversationTesting.releaseOwner(await realpath(recordDirectory));
  const convSource = join(recordDirectory, "conversations", handle.conversationId + ".jsonl");
  const jobSource = join(recordDirectory, "jobs", "meter", job.runId + ".jsonl");
  const convResult = join(recordDirectory, "results", "conversations", handle.conversationId + ".jsonl");
  const jobResult = join(recordDirectory, "results", "jobs", "meter.jsonl");
  const paths = [convSource, jobSource, convResult, jobResult], previous = await Promise.all(paths.map(path => readFile(path)));
  let called = 0;
  const summarizeAudit = async () => { called++; return null; }; // It need not consume a record for prevalidation to apply.
  await assert.rejects(rebuildJobResults({ recordDirectory, services: { meter: { audits: { measured: empty }, summarizeAudit } } }), { code: "INVALID_DATA" });
  await assert.rejects(rebuildConversationResults({ recordDirectory, services: { chat: {
    audits: { ...createChatService().audits, "chat.response": marker }, summarizeAudit,
  } } }), { code: "INVALID_DATA" });
  assert.equal(called, 0); assert.equal(model.calls.length, 1);
  assert.deepEqual(await Promise.all(paths.map(path => readFile(path))), previous);
  const genericJobs = createJobRunner({ recordDirectory, services: {} });
  const genericConversation = await createConversationReader({ recordDirectory }).getConversation({ conversationId: handle.conversationId });
  assert(genericConversation);
  assert.equal((await observeThroughTurnEnd(genericConversation)).filter(row => row.type === "service.audit").length, 2);
  assert.equal((await Array.fromAsync(genericJobs.subscribeRecords({ runId: job.runId, signal: AbortSignal.timeout(hangGuardMs) }))).filter(row => row.type === "service.audit").length, 1);
});
