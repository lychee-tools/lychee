/** Provenance is a factory-bound capability, independent of domain, client aliases and event text. */
import { stage2AuditServices } from "../conversation/fixtures.ts";
import { event as declareEvent, payload as auditPayload, text } from "../fixtures/audit-events.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createJobRunner, rebuildJobResults, checkConversationRecord } from "../../index.ts";
import type { AuditCallback, AuditEntry } from "@lychee-tools/contract";
import { ConversationState } from "../../conversation/state.ts";

import { summarizeTurn, type TurnSummaryInput } from "../../conversation/turn-summary.ts";
import { emptyLlmUsage } from "../fixtures/usage.ts";
import type { LlmAuditEntry } from "../fixtures/llm.ts";
import { copyJson } from "../../value.ts";
import { fixture, rawRecords, audits, saveRun, code } from "../fixtures.ts";
const collect = async (records: AsyncIterable<AuditEntry>) => (await Array.fromAsync(records)).map(record => record.event);
const clientFactory = async () => ({ async [Symbol.asyncDispose]() {} });
function llmFact(event: LlmAuditEntry["event"], payload: LlmAuditEntry["payload"]) {
  return { type: "service.audit", event, payload: structuredClone(copyJson(payload)) };
}

test("independent clients keep audit provenance with the factory binding that emitted each record", async t => {
  const f = await fixture(t); let original: { fire(): Promise<void>; [Symbol.asyncDispose](): Promise<void> } | undefined, disposed = 0;
  const services = {
    primary: { description: "Synthetic scoped test service.", audits: {
      opaque: declareEvent("Recorded identity-like business fields.", auditPayload({ service: text, type: text, callId: text }, ["service", "type", "callId"])),
      closed: { description: "Disposed the primary client." },
    }, summarizeAudit: collect, clientFactory: async (audit: AuditCallback) => original = {
      async fire() { await audit({ event: "opaque", payload: { service: "forged", type: "llm.response", callId: "business" } }); }, async [Symbol.asyncDispose]() { disposed++; await audit({ event: "closed" }); },
    } },
    alias: { description: "Synthetic scoped test service.", audits: { "alias.created": { description: "Created an alias binding." } }, summarizeAudit: collect, clientFactory: async (audit: AuditCallback) => { await audit({ event: "alias.created" }); return { async fire() { await original!.fire(); } }; } },
  };
  const runner = createJobRunner({ recordDirectory: f.directory, services });
  const run = await runner.run({ jobId: "alias", async execute({ primary, alias }) { assert.notEqual(primary, alias); await alias.fire(); } });
  assert.equal(disposed, 1); assert.deepEqual(run.summary, { primary: ["opaque", "closed"], alias: ["alias.created"] });
  const rows = await Array.fromAsync(runner.subscribeRecords({ runId: run.runId, signal: new AbortController().signal }));
  const event = rows.find(row => row.type === "service.audit" && row.event === "opaque"); assert(event?.type === "service.audit");
  assert.equal(event.service, "primary"); assert.deepEqual(event.payload, { service: "forged", type: "llm.response", callId: "business" });
  const raw = await readFile(join(f.directory, "jobs", "alias", run.runId + ".jsonl"));
  await rebuildJobResults({ recordDirectory: f.directory, services: { primary: { audits: services.primary.audits, summarizeAudit: collect }, alias: { audits: services.alias.audits, summarizeAudit: collect } } });
  assert.deepEqual(await runner.getRunResult(run.runId), run); assert.deepEqual(await readFile(join(f.directory, "jobs", "alias", run.runId + ".jsonl")), raw);
});

for (const stage of ["request-response", "duplicate", "identity", "transaction"] as const) test(`native ${stage} owner drift conflicts rather than forming another owner bucket`, async t => {
  const f = await fixture(t), raw = rawRecords("provenance", "example");
  const declarations = stage === "transaction" ? f.options.services.storage.audits : f.options.services.llm.audits;
  if (stage === "transaction") {
    raw.push({ type: "service.audit", service: "first", event: "storage.beforeTransaction", payload: { callId: "same", filePath: "/synthetic" } });
    raw.push({ type: "service.audit", service: "second", event: "storage.afterTransaction", payload: { callId: "same", filePath: "/synthetic", elapsedMs: 1, outcome: "committed" } });
  } else {
    const { before, after } = audits("same");
    const request = llmFact("llm.request", before);
    const response = stage === "duplicate" ? request : llmFact("llm.response", after);
    raw.push({ ...request, service: "first" }); raw.push({ ...response, service: "second" });
  }
  raw.push({ type: "job.end", status: "completed" }); await saveRun(f.directory, "provenance", raw.result);
  let calls = 0;
  await assert.rejects(rebuildJobResults({ recordDirectory: f.directory, services: { first: { audits: declarations, summarizeAudit: async () => { calls++; return {}; } }, second: { audits: declarations } } }), code("INVALID_DATA"));
  assert.equal(calls, 0);
});

test("main and auxiliary model calls have separate channels even with identical native callId", async () => {
  const state = new ConversationState("conversation", stage2AuditServices);
  let completed: TurnSummaryInput | undefined;
  const rows = [
    { type: "conversation.info" }, { type: "turn.user", message: "synthetic" },
    { type: "turn.start", turnSequence: 2, instructions: "synthetic system" },
    { type: "service.audit", service: "llm", event: "llm.request", payload: audits("same").before },
    { type: "service.audit", service: "chat", event: "chat.request", payload: {
      callId: "same", provider: "synthetic", model: "synthetic", timeoutMs: 300000,
      instructionsSha256: "a".repeat(64), toolsSha256: "b".repeat(64),
    } },
    { type: "turn.end", turnSequence: 2, status: "failed", errorCode: "INTERRUPTED", errorMessage: "The turn was interrupted." },
  ];
  for (const [i, row] of rows.entries()) {
    const candidate = { ...row, conversationId: "conversation", sequence: i + 1, at: "2026-01-01T00:00:00.000Z" };
    assert(checkConversationRecord(candidate));
    completed = state.observe(candidate);
  }
  assert(completed);
  const expected = emptyLlmUsage(); expected.tokenUsage.requests = 1; expected.tokenUsage.incompleteRequests = 1;
  assert.deepEqual((await summarizeTurn(stage2AuditServices, completed)).summary, { chat: expected, llm: expected, storage: { writeStats: { commits: 0 } } });
});

test("a registered statistic is called once even with no audit facts", async t => {
  const f = await fixture(t); let calls = 0;
  const runner = createJobRunner({ recordDirectory: f.directory, services: { first: { description: "Synthetic scoped test service.", audits: {}, clientFactory, summarizeAudit: async () => { calls++; return {}; } } } });
  const result = await runner.run({ jobId: "none", async execute() {} }); assert.deepEqual(result.summary, { first: {} }); assert.equal(calls, 1);
});
