import { recordsJsonl } from "../record-view.ts";
/** Shared server-side durable schemas enforce each execution model's own stream lifecycle. */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { Check } from "typebox/value";
import { checkFixtureRecord as checkRunRecord, conversationRecordSchema as runRecordSchema } from "../record-check.ts";
import { createJobRunner } from "../../index.ts";
import type { ConversationRecord } from "../../index.ts";
import { conversationFixture, modelFixture } from "./fixtures.ts";
import { configuration, job, code, runRecords, prefixRecords } from "../fixtures.ts";

const base = { conversationId: "r00000001", sequence: 2, at: "2026-01-01T00:00:00.000Z" };
const accepted = { ...base, type: "turn.user", message: "Pending" } as const;
const assistant = { ...base, type: "turn.assistant", message: "", itemId: "msg_native" } as const;
const reasoning = { ...base, type: "turn.reasoning", itemId: "rs_native", encryptedContent: "private", summary: ["Summary"] } satisfies ConversationRecord;
const result = { ...base, type: "tool.response", callId: "native", status: "failed", result: { code: "RESULT_UNAVAILABLE" } } as const;
const interrupted = { ...base, type: "turn.end", turnSequence: 2, status: "failed", errorCode: "INTERRUPTED", errorMessage: "Interrupted" } as const;
const cancelled = { ...base, type: "service.audit", service: "chat", event: "chat.response",
  payload: { callId: "native-audit-id", status: "cancelled", elapsedMs: 1 } } as const;
const entries: ConversationRecord[] = [
  { ...base, sequence: 1, type: "conversation.info" }, accepted,
  { ...base, type: "turn.start", turnSequence: 2, instructions: "System" },
  assistant, reasoning,
  { ...base, type: "tool.request", callId: "native", itemId: "fc_native", kind: "read", name: "lookup", arguments: {} },
  { ...base, type: "tool.decision", callIds: ["native"], decision: "approve" },
  { ...base, type: "tool.start", callId: "native" }, result,
  { ...base, type: "turn.end", turnSequence: 2, status: "completed" },
  { ...base, type: "turn.end", turnSequence: 2, status: "stopped" }, interrupted,
  { ...base, type: "service.audit", service: "chat", event: "chat.request", payload: {
    callId: "native-audit-id", provider: "synthetic", model: "fixture", timeoutMs: 300000,
    instructionsSha256: "a".repeat(64), toolsSha256: "b".repeat(64),
  } },
  { ...cancelled, payload: { ...cancelled.payload, status: "completed" } }, cancelled,
];
const ajv = new Ajv({ strict: true, ownProperties: true }); addFormats(ajv);
const validate = ajv.compile(JSON.parse(JSON.stringify(runRecordSchema)));
for (const entry of entries) test(`conversation schema agrees across validators: ${entry.type}${"event" in entry ? ` ${entry.event}` : ""}${"status" in entry ? ` ${entry.status}` : ""}`, () => {
  assert.equal(validate(entry), true, JSON.stringify(validate.errors)); assert.equal(Check(runRecordSchema, entry), true); assert.equal(checkRunRecord(entry), true);
  for (const invalid of [{ ...entry, attention: true }, { ...entry, extra: 1 }]) {
    assert.equal(validate(invalid), false); assert.equal(Check(runRecordSchema, invalid), false); assert.equal(checkRunRecord(invalid), false);
  }
});

test("public projection fields are closed and chat cancellation carries no fabricated error", () => {
  const invalid = [
    { ...assistant, data: { responseSequence: 1, outputIndex: 0, opaqueData: "private" } },
    { ...reasoning, opaqueData: "legacy" }, { ...result, message: "duplicate result" },
    { ...interrupted, errorCode: "BUDGET_EXCEEDED" }, { ...interrupted, status: "completed" },
    { ...cancelled, payload: { ...cancelled.payload, error: { code: "TIMEOUT", message: "wrong" } } },
    { ...cancelled, toolKinds: {} },
    { ...interrupted, type: "processing.stop" },
  ];
  for (const row of invalid) {
    assert.equal(validate(row), false); assert.equal(Check(runRecordSchema, row), false); assert.equal(checkRunRecord(row), false);
  }
});

test("Job auxiliary LLM retains generate, audit identity and token accounting without exposing main chat", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), runner = createJobRunner(configuration(f.recordDirectory, f.ledgerFile));
  const summary = await runner.run(job(async ({ llm }) => {
    assert.equal("chat" in llm, false);
    assert.deepEqual(await llm.generate({ instructions: "Synthetic", input: "", outputSchema: { type: "object" } }),
      { status: "completed", output: { value: 7 } });
  }));
  assert.equal(summary.status, "completed"); assert.ok("runId" in summary); assert.equal(summary.summary.llm.tokenUsage.requests, 1); assert.equal(summary.summary.llm.tokenUsage.inputTokens, 10);
  const rows = await runRecords(runner, summary.runId);
  const audits = rows.filter(r => r.type === "llm.request" || r.type === "llm.response");
  assert.deepEqual(audits.map(row => [row.type, row.service, row.data.operation, row.callId]),
    [["llm.request", "llm", "generate", model.records[0].callId], ["llm.response", "llm", "generate", model.records[1].callId]]);
  assert.equal(model.calls.length, 0);
  assert.equal(JSON.stringify(rows).includes("abortSignal"), false);
});

test("the Job reader rejects conversation records even though the shared schema accepts them", async t => {
  const f = await conversationFixture(t), path = join(f.recordDirectory, "jobs", "example"); await mkdir(path, { recursive: true, mode: 0o700 });
  const rows = [{ runId: base.conversationId, at: base.at, sequence: 1, type: "job.start", jobId: "example" }, accepted];
  await writeFile(join(path, `${base.conversationId}.jsonl`), recordsJsonl(rows), { mode: 0o600 });
  const runner = createJobRunner(configuration(f.recordDirectory, f.ledgerFile));
  await assert.rejects(prefixRecords(runner, base.conversationId, 2), code("INVALID_DATA"));
});
