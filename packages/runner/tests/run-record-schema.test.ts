import assert from "node:assert/strict";
import { checkedFixtureRecord } from "./record-view.ts";
import { ConversationState } from "../conversation/state.ts";
import { code } from "./fixtures.ts";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import ts from "typescript";
import { Check } from "typebox/value";
import { checkFixtureRecord as checkRunRecord, conversationRecordSchema as runRecordSchema } from "./record-check.ts";
import { jobRecordEnvelopeSchema } from "../job/record-schema.ts";
import { copyJson } from "../value.ts";

const ajv = new Ajv({ strict: true, allErrors: true });
addFormats(ajv);
const conversation = ajv.compile(JSON.parse(JSON.stringify(runRecordSchema)));
const job = ajv.compile(JSON.parse(JSON.stringify(jobRecordEnvelopeSchema)));
function validate(value: unknown) { return job(value) || conversation(value); }
const base = { runId: "r00000001", sequence: 1, at: "2026-10-03T03:00:00.000Z" };
const modelRequest = { timeoutMs: 300000, parameters: {} };
const modelResponse = { metadata: { elapsedMs: 12, tokenUsage: { inputTokens: 10, outputTokens: 2 } } };
const receipt = { filename: "receipt.pdf", sha256: "a".repeat(64), bytes: 25 };
const elapsed = { elapsedMs: 3 };

function accepts(value: unknown): boolean {
  let captured;
  try { captured = copyJson(value); } catch { return false; }
  const accepted = validate(captured);
  assert.equal(Check(runRecordSchema, captured) || Check(jobRecordEnvelopeSchema, captured), accepted);
  const strict = checkRunRecord(captured);
  if (strict) assert(accepted);
  return strict;
}
function record(event: string, data: unknown) { return { ...base, type: "service.audit", service: "synthetic", event, payload: { callId: "c1", ...(data as object) } }; }

const examples = [
  { ...base, type: "job.start", jobId: "import-receipts" },
  { ...base, type: "job.end", status: "completed" },
  { ...base, type: "job.end", status: "failed", errorCode: "JOB_FAILED", errorMessage: "fixture" },
  { ...base, type: "job.log", level: "warning", event: "needs review", payload: { nested: [null, false, 0, "fixture"] } },
  { ...base, type: "job.log", level: "error", event: "step failed" },
  { ...base, type: "runner.log", level: "info", event: "fixture" },
  { ...base, type: "runner.log", level: "error", event: "fixture", payload: { code: "EIO" } },
  record("llm.request", { ...modelRequest, operation: "generate", request: { instructions: "fixture", input: "", outputSchema: {} } }),
  record("llm.request", { ...modelRequest, operation: "generate", request: { instructions: "fixture", input: { filename: "receipt.pdf", dataBase64: "JVBERi0=" }, outputSchema: {} } }),
  record("llm.request", { ...modelRequest, operation: "search", request: { query: "fixture", outputSchema: {} } }),
  record("llm.response", { ...modelResponse, operation: "generate", response: { status: "completed", output: null } }),
  record("llm.response", { ...modelResponse, operation: "search", response: { status: "completed", output: { found: false }, sources: [] } }),
  record("llm.response", { metadata: { elapsedMs: 1 }, operation: "generate", response: { status: "failed", error: { code: "TRANSPORT", message: "fixture" } } }),
  record("gmail.request", { account: "fixture@example.test", operation: "search", request: { query: "fixture" } }),
  record("gmail.request", { account: "fixture@example.test", operation: "thread", request: { thread_id: "t1" } }),
  record("gmail.response", { account: "fixture@example.test", metadata: elapsed, operation: "search", response: { status: "completed", result: [] } }),
  record("gmail.response", { account: "fixture@example.test", metadata: elapsed, operation: "thread", response: { status: "completed", result: [{ thread_id: "t1", message_id: "m1", subject: "fixture" }] } }),
  record("gmail.response", { account: "fixture@example.test", metadata: elapsed, operation: "thread", response: { status: "failed", error: { code: "READ_FAILED", message: "fixture" } } }),
  record("receipts.request", { operation: "list", request: {} }),
  record("receipts.request", { operation: "read", request: { filename: receipt.filename, page: "all" } }),
  record("receipts.request", { operation: "inspect", request: { filename: receipt.filename } }),
  record("receipts.request", { operation: "merge", request: { sources: [{ filename: receipt.filename, sha256: receipt.sha256 }, { filename: "b.pdf", sha256: receipt.sha256 }], outputFilename: "out.pdf" } }),
  record("receipts.request", { operation: "verifyUnchanged", request: { filename: receipt.filename, sha256: receipt.sha256 } }),
  record("receipts.response", { operation: "list", request: {}, metadata: elapsed, response: { status: "completed", result: [receipt.filename] } }),
  record("receipts.response", { operation: "read", request: { filename: receipt.filename, page: "all" }, metadata: elapsed, response: { status: "completed", result: { source: receipt, page: "all", pdf: { sha256: receipt.sha256, bytes: receipt.bytes } } } }),
  record("receipts.response", { operation: "inspect", request: { filename: receipt.filename }, metadata: elapsed, response: { status: "completed", result: { ...receipt, pageCount: 1 } } }),
  record("receipts.response", { operation: "merge", request: { sources: [{ filename: receipt.filename, sha256: receipt.sha256 }, { filename: "b.pdf", sha256: receipt.sha256 }], outputFilename: "out.pdf" }, metadata: elapsed, response: { status: "completed", result: { ...receipt, filename: "out.pdf", pageCount: 2 } } }),
  record("receipts.response", { operation: "verifyUnchanged", request: { filename: receipt.filename, sha256: receipt.sha256 }, metadata: elapsed, response: { status: "completed", result: receipt } }),
  record("receipts.response", { operation: "list", request: {}, metadata: elapsed, response: { status: "failed", error: { code: "IO_FAILED", message: "fixture" } } }),
  record("message.request", { message: "transactions.created" }),
  record("message.response", { message: "transactions.created", outcome: "buffered" }),
  record("storage.beforeTransaction", { filePath: "/private/fixture.yaml" }),
  record("storage.beforeCommit", { filePath: "/private/fixture.yaml", changed: true, before: { originalField: 1 }, after: { originalField: 2 } }),
  record("storage.beforeCommit", { filePath: "/private/fixture.yaml", changed: false, sha256: receipt.sha256 }),
  record("storage.afterTransaction", { filePath: "/private/fixture.yaml", elapsedMs: 1, outcome: "committed" }),
  record("storage.afterTransaction", { filePath: "/private/fixture.yaml", elapsedMs: 1, outcome: "unchanged" }),
  record("storage.afterTransaction", { filePath: "/private/fixture.yaml", elapsedMs: 1, outcome: "not-written", error: { code: "UPDATE_FAILED", message: "fixture" } }),
  record("storage.afterTransaction", { filePath: "/private/fixture.yaml", elapsedMs: 1, outcome: "uncertain", error: { code: "WRITE_UNCERTAIN", message: "fixture" } }),
];

for (const [index, value] of examples.entries()) {
  test(`target schema accepts ${value.type} variant ${index}`, () => {
    assert(accepts(value));
    assert(!accepts({ ...value, elapsedMs: 1 }), "the removed cumulative field is rejected");
    assert(!accepts({ ...value, unexpected: true }));
    assert(!accepts({ ...value, attention: true }));
    if (value.type === "service.audit" && "payload" in value) {
      const { callId, ...missing } = value.payload as { callId: string };
      assert(accepts({ ...value, payload: missing }));
      assert(!accepts({ ...value, callId }), "call identity belongs only to the complete library payload");
    }
  });
}

test("historical storage snapshots retain category as recorded evidence independently of the current ledger area field", () => {
  const procurement = { id: "p0001", category: "Guest bathroom", title: "Mirror", note: "", item_ids: [], pending_items: [] };
  const before = { procurements: [procurement], transactions: [], fulfillments: [] };
  const after = { ...before, procurements: [{ ...procurement, note: "Original note" }] };
  const entry = record("storage.beforeCommit", { filePath: "/private/fixture.yaml", changed: true, before, after });
  const original = structuredClone(entry);
  assert.equal(accepts(entry), true);
  assert.deepEqual(entry, original);
  assert.equal(Object.hasOwn(after.procurements[0], "category"), true);
  assert.equal(Object.hasOwn(after.procurements[0], "area"), false);
});

test("historical item snapshots remain valid evidence without today's required note field", () => {
  const before = { transactions: [{ id: "t0001", items: [{ id: "i0001", title: "Old name", amount: 1, refund_of: null }] }] };
  const after = structuredClone(before); after.transactions[0].items[0].title = "New name at the time";
  const entry = record("storage.beforeCommit", { filePath: "/private/fixture.yaml", changed: true, before, after });
  const original = structuredClone(entry);
  assert.equal(accepts(entry), true); assert.deepEqual(entry, original);
  assert.equal(Object.hasOwn(after.transactions[0].items[0], "note"), false);
});

test("business levels are closed root envelopes; arbitrary event text never becomes a protocol record", () => {
  for (const level of ["info", "warning", "error"] as const) {
    const values = [{ type: "job.log", level }, { type: "service.audit", service: "synthetic" }];
    for (const wire of values) for (const event of ["job.end", "runner.log", "llm.response", "ordinary"]) {
      const value = { ...base, ...wire, event, payload: { type: "keep nested type", nested: { type: "job.end" } } };
      if (wire.type !== "service.audit" || event !== "llm.response") assert(accepts(value));
      for (const extra of [{ attention: true }, { attention: false }, { message: "old" }, { data: {} }, { callId: "not at root" }]) assert(!accepts({ ...value, ...extra }));
    }
  }
  assert(!accepts({ ...base, type: "job.log", event: "legacy" }));
  for (const type of ["log.info", "log.warning", "log.error", "runner.error"]) {
    assert(!accepts({ ...base, type, event: "legacy", message: "legacy", payload: {} }));
  }
  assert(!accepts({ ...base, type: "runner.log", event: "legacy", message: "old", details: {} }));
  assert(!accepts({ ...base, type: "llm.response", callId: "legacy", data: { operation: "generate", response: { status: "completed", output: null }, metadata: { elapsedMs: 1 } } }));
});

test("Job lifecycle data is closed; native audit content is a JSON object", () => {
  for (const invalid of [
    { ...base, type: "unknown" },
    { ...base, type: "job.start", data: { status: "finished" } },
    { ...base, type: "job.end", data: { status: "failed" } },
    { ...base, type: "job.end", data: { status: "finished", failure: { code: "JOB_FAILED", message: "fixture" } } },
  ]) assert(!accepts(invalid), JSON.stringify(invalid));
  for (const payload of [{}, { response: { status: "alien" } }, { metadata: { elapsedMs: -1 } }]) {
    assert(accepts({ ...record("llm.response", {}), payload }));
  }
});

test("job.log, tool.log and runner.log share level/event/payload fields; tool.log alone carries callId", () => {
  const conv = { conversationId: "c1", sequence: 5, at: base.at };
  for (const level of ["info", "warning", "error"]) {
    assert(accepts({ ...base, type: "job.log", level, event: "e" }));
    assert(accepts({ ...base, type: "runner.log", level, event: "e", payload: { a: 1 } }));
    assert(accepts({ ...conv, type: "runner.log", level, event: "e", payload: {} }));
    assert(accepts({ ...conv, type: "tool.log", level, callId: "call-1", event: "e", payload: { a: [1] } }));
  }
  for (const level of [undefined, "warn", "debug", "INFO", 1]) {
    for (const wire of [{ ...base, type: "job.log" }, { ...base, type: "runner.log" }, { ...conv, type: "tool.log", callId: "call-1" }]) assert(!accepts({ ...wire, event: "e", level }));
  }
  assert(!accepts({ ...conv, type: "tool.log", level: "info", event: "e" }), "tool.log requires callId");
  assert(!accepts({ ...conv, type: "tool.log", level: "info", callId: "", event: "e" }));
  assert(!accepts({ ...base, type: "tool.log", level: "info", callId: "call-1", event: "e" }), "tool.log belongs to Conversation");
  for (const wire of [{ ...base, type: "job.log" }, { ...base, type: "runner.log" }, { ...conv, type: "runner.log" }]) {
    assert(!accepts({ ...wire, level: "info", event: "e", callId: "call-1" }), "only tool.log has callId");
  }
  for (const payload of [[], "s", 1, true, null]) {
    for (const wire of [{ ...base, type: "job.log" }, { ...base, type: "runner.log" }, { ...conv, type: "runner.log" }, { ...conv, type: "tool.log", callId: "call-1" }]) {
      assert(!accepts({ ...wire, level: "info", event: "e", payload }), `${wire.type} root payload ${JSON.stringify(payload)}`);
    }
  }
  assert(!accepts({ ...conv, type: "job.log", level: "info", event: "e" }), "job.log belongs to Job");
});

test("metadata validates safe sequence values, UTC dates and exact identifiers", () => {
  const valid = { ...base, type: "job.log", level: "info", event: "fixture" };
  for (const sequence of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"]) assert(!accepts({ ...valid, sequence }));
  for (const runId of ["", "../outside", "x/y", "x\ny", "r1\n", "x".repeat(129)]) assert(!accepts({ ...valid, runId }));
  for (const at of ["2026-02-30T00:00:00.000Z", "2026-10-03T25:00:00Z", "2026-10-03T03:00:60Z", "2026-10-03", "2026-10-03T03:00:00+00:00", `${base.at}\n`]) assert(!accepts({ ...valid, at }));
  assert(accepts({ ...valid, at: "2026-10-03T03:00:00Z" }));
  assert(!accepts({ ...base, type: "job.start", jobId: "example\n" }));
});

test("recursive JSON schemas preserve ordinary material and safe capture rejects non-JSON values", () => {
  let data: unknown = { "line\nbreak": [null, true, -0, "fixture"] };
  for (let i = 0; i < 100; i++) data = { nested: [data] };
  assert(accepts({ ...base, type: "job.log", level: "info", event: "fixture", payload: data }));
  let getters = 0;
  const cycle: Record<string, unknown> = {}; cycle.self = cycle;
  const sparse = [1]; sparse.length = 3;
  for (const invalid of [undefined, NaN, Infinity, new Date(), () => {}, BigInt(1), sparse, cycle,
    { get value() { getters++; return "unsafe"; } }, new Proxy({}, { ownKeys() { getters++; throw new Error("trap"); } })]) {
    assert(!accepts({ ...base, type: "job.log", level: "info", event: "fixture", payload: invalid }));
  }
  assert.equal(getters, 0);
});

test("exported schemas are deeply frozen and contain no permissive any/unknown schema placeholders", () => {
  const seen = new Set<object>();
  function visit(value: object) {
    if (seen.has(value)) return; seen.add(value);
    assert(Object.isFrozen(value));
    for (const child of Object.values(value)) if (child !== null && typeof child === "object") visit(child);
  }
  visit(runRecordSchema);
  const source = readFileSync(new URL("../job/record-schema.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /Type\.(?:Any|Unknown)\(/);
});

test("record documentation JSONL examples use the current shared schema", () => {
  const readme = readFileSync(new URL("../RECORDS.md", import.meta.url), "utf8");
  const blocks = [...readme.matchAll(/```jsonl\n([\s\S]*?)\n```/g)];
  assert(blocks.length > 0);
  for (const block of blocks) for (const line of block[1].split("\n")) {
    const row = JSON.parse(line) as { type?: string; createdAt?: unknown };
    // Result-file examples share the fence; docs.test.ts validates them with the result contracts.
    if (row.type === "run.result" || row.type === "conversation.info" && row.createdAt !== undefined) continue;
    assert(accepts(row));
  }
});

test("owners discriminate shared services and reject mixed or foreign lifecycle envelopes", () => {
  const { runId: _id, ...fields } = base; void _id;
  const conversation = { ...fields, conversationId: "c1" };
  const info = { ...conversation, type: "conversation.info" };
  assert(accepts(info)); assert(checkRunRecord(info)); assert("conversationId" in info); assert(!("runId" in info));
  assert(!accepts({ ...info, sequence: 2 }));
  assert(!accepts({ ...info, data: {} }));
  assert(!accepts({ ...info, runId: base.runId }));
  assert(!accepts({ ...base, type: "conversation.info" }));
  for (const value of examples) {
    assert(checkRunRecord(value)); assert("runId" in value); assert(!("conversationId" in value));
    const { runId: _run, ...payload } = value; void _run;
    const type = String((value as { type: unknown }).type), event = (value as { event?: unknown }).event;
    const other = { ...payload, conversationId: "c1", ...(type === "service.audit" && event !== undefined ? { service: String(event).startsWith("message.") ? "messageBuffer" : String(event).split(".")[0] } : {}) };
    const shared = type === "service.audit" || type === "runner.log";
    assert.equal(accepts(other), shared, type);
    assert(!accepts({ ...value, conversationId: "c1" }));
  }
  const variants = [
    { type: "turn.user", message: "input" },
    { type: "turn.start", turnSequence: 2, instructions: "system" },
    { type: "turn.assistant", message: "", itemId: "msg_native" },
    { type: "turn.reasoning", itemId: "reason_native", encryptedContent: null, summary: [] },
    { type: "tool.request", callId: "tool", itemId: "fc_native", kind: "read", name: "query", arguments: {} },
    { type: "tool.decision", callIds: ["tool"], decision: "approve", reason: "" },
    { type: "tool.start", callId: "tool" },
    { type: "tool.response", callId: "tool", status: "completed", result: false },
    { type: "turn.end", turnSequence: 2, status: "completed" },
    { type: "turn.end", turnSequence: 2, status: "failed", errorCode: "INTERRUPTED", errorMessage: "failed" },
    { type: "turn.end", turnSequence: 2, status: "stopped" },
  ];
  for (const variant of variants) {
    assert(accepts({ ...conversation, ...variant }), variant.type);
    assert(!accepts({ ...base, ...variant }), variant.type);
    assert(!accepts({ ...conversation, ...variant, data: {} }), variant.type);
  }
  for (const variant of [
    { type: "system.message", message: "system" }, { type: "developer.message", message: "host facts", data: { inputSequence: 2 } },
    { type: "approval.request", callIds: ["tool"] }, { type: "approval.response", callIds: ["tool"], data: { decision: "approve" } },
    { type: "processing.stop", data: { inputSequence: 2 } }, { type: "event.stopped", message: "stopped", data: { inputSequence: 2 } },
  ]) assert(!accepts({ ...conversation, ...variant }), variant.type);
});

test("chat audits have a closed envelope and open payload; tool kind and distinct native IDs live on proposals", () => {
  const { runId, ...envelope } = base;
  const owner = { ...envelope, conversationId: "c1" };
  const chat = { ...owner, sequence: 4, type: "service.audit", service: "chat", event: "chat.response",
    payload: { callId: "model-uuid", status: "completed", elapsedMs: 1 } };
  const request = { ...chat, event: "chat.request", payload: { callId: "model-uuid" } };
  assert(accepts(request)); assert(accepts(chat));
  assert(accepts({ ...request, payload: { ...request.payload, extension: [null, -0] } }));
  assert(!accepts({ ...request, extension: {} }));
  assert(accepts({ ...chat, service: "llm" }));
  assert(!accepts({ ...chat, event: "llm.response" }));
  for (const status of ["completed", "cancelled", "refused", "incomplete", "failed"]) {
    const payload = { ...chat.payload, status };
    const failed = status !== "completed" && status !== "cancelled", error = { code: "TRANSPORT", message: "failed" };
    const value = { ...chat, payload: failed ? { ...payload, error } : payload };
    assert(accepts(value));
    assert(!accepts({ ...value, toolKinds: {} }));
    assert(!accepts({ ...value, payload: failed ? payload : { ...payload, error } }));
  }
  for (const value of examples) assert(!accepts({ ...value, toolKinds: {} }), value.type);
  // Job's generic service audit remains unchanged, even if an application uses these names.
  const { conversationId: _owner, ...other } = chat; void _owner;
  assert(accepts({ ...other, runId }));
  assert(!accepts({ ...other, runId, toolKinds: {} }));

  const state = new ConversationState(owner.conversationId);
  for (const row of [
    { ...owner, type: "conversation.info" },
    { ...owner, sequence: 2, type: "turn.user", message: "input" },
    { ...owner, sequence: 3, type: "turn.start", turnSequence: 2, instructions: "system" }, chat,
  ]) state.observe(checkedFixtureRecord(row));
  const read = { ...owner, sequence: 5, type: "tool.request", callId: "call_a", itemId: "fc_a", kind: "read", name: "query", arguments: {} };
  const write = { ...read, sequence: 6, callId: "__proto__", itemId: "fc_b", kind: "write", name: "applyChanges", arguments: { x: -0 } };
  assert(!accepts({ ...read, callId: "call_a|fc_a" }));
  assert(!accepts({ ...read, toolKinds: { call_a: "read" } }));
  state.observe(checkedFixtureRecord(read)); state.observe(checkedFixtureRecord(write));
  assert.deepEqual([...state.active!.tools.values()].map(({ callId, itemId, kind }) => ({ callId, itemId, kind })),
    [{ callId: "call_a", itemId: "fc_a", kind: "read" }, { callId: "__proto__", itemId: "fc_b", kind: "write" }]);
  assert.ok(Object.is(state.active!.tools.get("__proto__")!.arguments.x, -0));
  for (const duplicate of [{ ...write, sequence: 7, itemId: "fc_distinct" }, { ...write, sequence: 7, callId: "call_distinct" }]) {
    const row = checkedFixtureRecord(duplicate);
    assert.throws(() => state.fork().observe(row), code("INVALID_DATA"));
  }
});

test("tool projections require a read/write kind and the unknown boundary is side-effect free", () => {
  const tool = { conversationId: "c1", sequence: 5, at: base.at, type: "tool.request", callId: "t1",
    kind: "read", name: "query", arguments: {} };
  assert(accepts(tool)); const { kind: _kind, ...fields } = tool; void _kind;
  assert(!accepts(fields));
  for (const kind of [null, "unknown", false]) assert(!accepts({ ...fields, kind }));
  let callbacks = 0;
  const hostile = Object.defineProperty({}, "type", { enumerable: true, get() { callbacks++; return "job.log"; } });
  const proxy = new Proxy({}, { getOwnPropertyDescriptor() { callbacks++; throw new Error("trap"); }, ownKeys() { callbacks++; throw new Error("trap"); } });
  for (const value of [hostile, proxy, { ...base, type: "job.log", level: "info", event: "x", payload: { toJSON() { callbacks++; } } }]) assert(!checkRunRecord(value));
  assert.equal(callbacks, 0);
  const captured = copyJson({ ...tool, arguments: { zero: -0 } });
  assert(checkRunRecord(captured)); assert(captured.type === "tool.request"); assert(Object.is(captured.arguments.zero, -0));
  assert.throws(() => copyJson([[[]]], "INVALID_ARGUMENT", "test", { depth: 1, nodes: 100 }));
  assert.throws(() => copyJson([1, 2, 3], "INVALID_ARGUMENT", "test", { depth: 10, nodes: 3 }));
});

test("Static inference fixes payloads by type and operation, including forbidden attention", () => {
  const file = resolve(import.meta.dirname, "__run_record_types__.ts");
  const code = `
import { createJobRunner, type JobRecord, type ServiceDefinitions } from '../index.ts';
import type { AuditCallback, Service } from '@lychee-tools/contract';
import type { ConversationRecord, conversationRecordSchema } from '../index.ts';
import type { SchemaValue } from '@lychee-tools/contract';
import type { jobRecordEnvelopeSchema } from '../job/record-schema.ts';
import type { ChatAuditEntry } from '@lychee-tools/contract';
type RunRecord = JobRecord | ConversationRecord;
declare const entry: RunRecord;
type Custom = { alias: { description: string; audits: { 'count.read': { description: string } };
  clientFactory(audit: AuditCallback<{event: 'count.read'}>): Promise<{[Symbol.asyncDispose](): Promise<void>}> } };
declare const custom: JobRecord<Custom> | ConversationRecord<Custom>;
if (custom.type === 'service.audit' && custom.service === 'alias') {
  custom.service satisfies 'alias'; custom.event satisfies 'count.read';
  // @ts-expect-error an entry that declares no payload does not gain a generic payload field
  custom.payload;
}
const info: ConversationRecord = { conversationId:'c1', sequence:1, at:'2026-01-01T00:00:00.000Z', type:'conversation.info' };
const { type: _info, ...conversationBase } = info;
const chatHeader = { ...conversationBase, sequence: 2, type:'service.audit', service:'chat', event:'chat.response' } as const;
const reply: ConversationRecord<{}> = { ...chatHeader, payload:{ callId:'m1', status:'completed' } };
// @ts-expect-error chat response requires status
const missingStatus: ConversationRecord<{}> = { ...chatHeader, payload:{ callId:'m1' } };
// @ts-expect-error generic ConversationRecord does not declare tool policies on chat audit payloads
const extraPolicy: ConversationRecord<{}> = { ...chatHeader, payload:{ callId:'m1', status:'completed', toolKinds:{} } };
// @ts-expect-error raw Conversation records use conversationId, never runId
const wrongOwner: ConversationRecord = { runId:'r1', sequence:1, at:'2026-01-01T00:00:00.000Z', type:'conversation.info' };
// @ts-expect-error the tool strategy is a required projection fact
const missingKind: ConversationRecord = { ...conversationBase, sequence:2, type:'tool.request', callId:'t1', name:'query', arguments:{} };
if (entry.type === 'tool.start') {
  entry.callId satisfies string;
  // @ts-expect-error a start fact has no result
  entry.result;
} else if (entry.type === 'tool.decision') {
  entry.callIds satisfies string[];
  entry.decision satisfies 'approve' | 'reject';
  entry.reason satisfies string | undefined;
  // @ts-expect-error a decision has no business result
  entry.result;
} else if (entry.type === 'tool.response') {
  entry.status satisfies 'completed' | 'failed' | 'skipped';
  if (entry.status === 'skipped') {
    const result = entry.result;
    result satisfies import('@lychee-tools/contract').JsonValue;
    if (result !== null && typeof result === 'object' && !Array.isArray(result) && result.code === 'PREVIOUS_CALL_FAILED' && typeof result.failedCallId === 'string') {
      result.failedCallId satisfies string;
    }
  }
  // @ts-expect-error final result has no approval decision
  entry.decision;
}
const base = { runId:'r00000001', sequence:1, at:'2026-10-03T03:00:00Z' };
const review: RunRecord = {...base,type:'job.log',level:'warning',event:'fixture',payload:{type:'nested type stays'}};
const sharedJob: JobRecord = {...base,type:'service.audit',service:'custom',event:'custom',payload:{type:'job.audit'}};
const sharedConversation: ConversationRecord = {conversationId:'c1',sequence:1,at:base.at,type:'service.audit',service:'custom',event:'custom',payload:{type:'conversation.audit'}};

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
type ServiceAudit<R> = Extract<R, { type: 'service.audit' }>;
type DefaultJob = Assert<Same<JobRecord, SchemaValue<typeof jobRecordEnvelopeSchema>>>;
type DefaultConversation = Assert<Same<Exclude<ConversationRecord, { type: 'service.audit' }>, Exclude<SchemaValue<typeof conversationRecordSchema>, { type: 'service.audit' }>>>;
type WideConversationAuditName = Assert<Same<ServiceAudit<ConversationRecord>['service'], string>>;
type WideJob = Assert<Same<JobRecord<ServiceDefinitions>, JobRecord>>;
type WideConversation = Assert<Same<ConversationRecord<ServiceDefinitions>, ConversationRecord>>;
type EmptyJob = Assert<Same<ServiceAudit<JobRecord<{}>>, never>>;
type EmptyConversationAudit = ServiceAudit<ConversationRecord<{}>>;
type ChatWire = { type: 'service.audit'; service: 'chat'; conversationId: string; sequence: number; at: string } & ChatAuditEntry;
type EmptyConversationKeepsOnlyChat = Assert<EmptyConversationAudit extends ChatWire ? true : false>;
type EmptyConversationKeepsAllChat = Assert<ChatWire extends EmptyConversationAudit ? true : false>;

const leftAudits = { 'left.call': { description: 'Read the count.', payloadSchema: {
  type: 'object', properties: { count: { type: 'number' } }, required: ['count'],
} } } as const;
const rightAudits = { 'right.call': { description: 'Read the name.', payloadSchema: {
  type: 'object', properties: { name: { type: 'string' } }, required: ['name'],
} } } as const;
declare const left: Service<AsyncDisposable, typeof leftAudits>;
declare const right: Service<AsyncDisposable, typeof rightAudits>;
type Choices = { left: typeof left } | { right: typeof right };
declare const choices: Choices;
createJobRunner({ services: choices, recordDirectory: '/synthetic' });
const header = { type: 'service.audit', sequence: 2, at: base.at } as const;
const leftAudit = { ...header, event: 'left.call', service: 'left', payload: { count: 1 } } as const;
const rightAudit = { ...header, event: 'right.call', service: 'right', payload: { name: 'synthetic' } } as const;
const leftJob: JobRecord<Choices> = { ...leftAudit, runId: base.runId };
const rightJob: JobRecord<Choices> = { ...rightAudit, runId: base.runId };
const leftConversation: ConversationRecord<Choices> = { ...leftAudit, conversationId: 'c1' };
const rightConversation: ConversationRecord<Choices> = { ...rightAudit, conversationId: 'c1' };
// @ts-expect-error a registry union does not mix one alias with another branch's entry
const mixedJob: JobRecord<Choices> = { ...leftJob, service: 'right' };
// @ts-expect-error Conversation also preserves alias/entry correlation
const mixedConversation: ConversationRecord<Choices> = { ...rightConversation, service: 'left' };

type Homogeneous = Record<string, typeof left>;
declare const homogeneous: Homogeneous;
createJobRunner({ services: homogeneous, recordDirectory: '/synthetic' });
const dynamicJob: JobRecord<Homogeneous> = { ...leftJob, service: 'dynamic-name' };
const dynamicConversation: ConversationRecord<Homogeneous> = { ...leftConversation, service: 'dynamic-name' };
// @ts-expect-error a dynamic name does not allow an unknown event
const dynamicJobEvent: JobRecord<Homogeneous> = { ...rightJob, service: 'dynamic-name' };
// @ts-expect-error a dynamic name does not allow an unknown event for Conversation either
const dynamicConversationEvent: ConversationRecord<Homogeneous> = { ...rightConversation, service: 'dynamic-name' };
// @ts-expect-error the known Job entry requires a numeric count
const dynamicJobPayload: JobRecord<Homogeneous> = { ...dynamicJob, payload: { count: 'synthetic' } };
// @ts-expect-error the known Conversation entry requires a numeric count
const dynamicConversationPayload: ConversationRecord<Homogeneous> = { ...dynamicConversation, payload: { count: 'synthetic' } };
// @ts-expect-error the old Job outer kind is not a current record
const oldJobAudit: RunRecord = {...base,type:'job.audit',event:'custom'};
// @ts-expect-error the old Conversation outer kind is not a current record
const oldConversationAudit: RunRecord = {conversationId:'c1',sequence:1,at:base.at,type:'conversation.audit',event:'custom'};
// @ts-expect-error a shared type does not erase the required Job identity
const wrongAuditOwner: JobRecord = sharedConversation;
// @ts-expect-error business envelopes have no attention metadata
const wrongAttention: RunRecord = {...base,type:'job.log',level:'info',event:'fixture',attention:true};
const received = {...base,type:'job.log',level:'info' as const,event:'fixture',payload:{fn:()=>{}}};
// @ts-expect-error non-literal payloads still require JSON capture
const wrongReceived: RunRecord = received;
// @ts-expect-error each type fixes the data shape
const wrongData: RunRecord = {...base,type:'job.start',data:{status:'finished'}};
// @ts-expect-error cumulative elapsedMs is absent from the wire envelope
const oldElapsed: RunRecord = {...base,type:'job.log',level:'info',event:'fixture',elapsedMs:1};
// @ts-expect-error generic business JSON still rejects functions
const nonJson: RunRecord = {...base,type:'job.log',level:'info',event:'fixture',payload:{fn:()=>{}}};
`;
  const options: ts.CompilerOptions = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, esModuleInterop: true };
  const host = ts.createCompilerHost(options), original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageVersion, ...rest) => name === file ? ts.createSourceFile(name, code, languageVersion, true) : original(name, languageVersion, ...rest);
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([file], options, host));
  assert.equal(diagnostics.length, 0, ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: name => name, getCurrentDirectory: () => process.cwd(), getNewLine: () => "\n",
  }));
});
