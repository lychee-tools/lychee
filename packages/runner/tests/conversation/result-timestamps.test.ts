/** Valid source seconds become canonical derived instants, without rewriting history or weakening result validation. */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { observeThroughTurnEnd } from "./observe.ts";
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkConversationRecord, rebuildConversationResults, type ConversationRecord } from "../../index.ts";
import { checkConversationInfo, checkConversationRunResult, checkConversationSummary } from "../../conversation/results.ts";

import { clock } from "../../clock.ts";
import { ConversationState } from "../../conversation/state.ts";

import { readConversation } from "../../conversation/files.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { readConversationResults, replaceConversationResults, type ConversationResultLine } from "../../conversation/result-files.ts";
import { code } from "../fixtures.ts";
import { createConversationRunner, stage2AuditServices, stage2Services, conversationFixture, modelFixture } from "./fixtures.ts";

const conversationId = "r00000001", milliseconds = "2026-01-01T00:00:00.000Z", seconds = "2026-01-01T00:00:00Z";
const canonical = (at: string) => new Date(at).toISOString();
function source(infoAt: string, startedAt: string, endedAt: string, outcome = "failed"): ConversationRecord[] {
  const payloads = [
    { type: "conversation.info", at: infoAt },
    { type: "turn.user", message: "Synthetic input" },
    { type: "turn.start", at: startedAt, turnSequence: 2, instructions: "Synthetic system" },
    ...(outcome === "completed" ? [
      { type: "service.audit", service: "chat", event: "chat.request", payload: { callId: "model", timeoutMs: 300_000,
        provider: "synthetic", model: "fixture", instructionsSha256: "a".repeat(64), toolsSha256: "b".repeat(64) } },
      { type: "service.audit", service: "chat", event: "chat.response", payload: { callId: "model", status: "completed", elapsedMs: 1 } },
      { type: "turn.assistant", message: "Synthetic answer" },
      { type: "turn.end", at: endedAt, turnSequence: 2, status: "completed" },
    ] : outcome === "stopped" ? [
      { type: "turn.end", at: endedAt, turnSequence: 2, status: "stopped" },
    ] : [{ type: "turn.end", at: endedAt, turnSequence: 2, status: "failed", errorCode: "INTERRUPTED", errorMessage: "Synthetic interrupted prefix" }]),
  ];
  return payloads.map((payload, i) => {
    const row: unknown = { conversationId: conversationId, sequence: i + 1, at: milliseconds, ...payload };
    assert(checkConversationRecord(row)); return row;
  });
}
async function saved(t: TestContext, rows: ConversationRecord[], tail = "") {
  const f = await conversationFixture(t);
  await mkdir(join(f.recordDirectory, "conversations"), { recursive: true, mode: 0o700 });
  const path = join(f.recordDirectory, "conversations", `${conversationId}.jsonl`);
  // Noncanonical JSON whitespace/CRLF and a residual tail catch accidental source reserialization.
  const bytes = Buffer.from(rows.map(row => ` \t${JSON.stringify(row)}\r\n`).join("") + tail);
  await writeFile(path, bytes, { mode: 0o600 });
  return { ...f, path, bytes, root: await realpath(f.recordDirectory), resultPath: join(f.recordDirectory, "results", "conversations", `${conversationId}.jsonl`) };
}

for (const [name, infoAt, startedAt, endedAt, outcome] of [
  ["minimal interrupted turn with seconds start", milliseconds, seconds, milliseconds, "failed"],
  ["seconds info and failed end", seconds, milliseconds, seconds, "failed"],
  ["all seconds", seconds, seconds, seconds, "failed"],
  ["mixed milliseconds and backwards clock", "2026-01-01T00:00:00.321Z", seconds, "2025-12-31T23:59:59.789Z", "failed"],
  ["seconds stopped end", seconds, "2026-01-01T00:00:00.123Z", seconds, "stopped"],
  ["seconds completed end", seconds, "2026-01-01T00:00:00.456Z", seconds, "completed"],
]) test(`public rebuild and strict queries normalize ${name} without changing any raw bytes`, async t => {
  const rows = source(infoAt, startedAt, endedAt, outcome), f = await saved(t, rows, name === "all seconds" ? '{"residual":' : "");
  if (name.startsWith("minimal")) assert.equal(rows.length, 4);
  const scan = await readConversation(f.path, conversationId, { services: stage2AuditServices }); assert.equal(scan.state.sequence, rows.length); assert.equal(scan.firstTurnSummaryFault, undefined);
  assert.equal(scan.state.createdAt, infoAt); // State/source facts retain their own representation.
  await f.runner.rebuildConversationResults();
  const published = await readConversationResults(f.root, conversationId), header = published[0], result = published[1];
  assert.ok(checkConversationInfo(header)); assert.ok(checkConversationRunResult(result));
  assert.deepEqual(header, { type: "conversation.info", conversationId: conversationId, createdAt: canonical(infoAt), updatedAt: canonical(infoAt) });
  assert.equal(result.startedAt, canonical(startedAt)); assert.equal(result.endedAt, canonical(endedAt));
  assert.equal(Date.parse(result.startedAt), Date.parse(startedAt)); assert.equal(Date.parse(result.endedAt), Date.parse(endedAt));
  assert.equal(result.turnSequence, 2); assert.equal(result.status, outcome);
  const handle = (await f.runner.getConversation({ conversationId: conversationId }))!, summary = await handle.getSummary();
  assert.ok(checkConversationSummary(summary)); assert.equal(summary.createdAt, canonical(infoAt)); assert.equal(summary.updatedAt, canonical(endedAt));
  assert.equal(summary.runCount, 1); assert.deepEqual(await f.runner.listConversations(), [summary]);
  assert.deepEqual(await readFile(f.path), f.bytes);
  const before = await readFile(f.resultPath); await f.runner.rebuildConversationResults();
  assert.deepEqual(await readFile(f.resultPath), before); assert.deepEqual(await readFile(f.path), f.bytes);
});

for (const infoAt of [seconds, "2026-01-01T00:00:00.123Z"]) test(`zero-run info ${infoAt} is canonical after public rebuild`, async t => {
  const f = await saved(t, source(infoAt, seconds, seconds).slice(0, 1)); await f.runner.rebuildConversationResults();
  const handle = (await f.runner.getConversation({ conversationId: conversationId }))!, summary = await handle.getSummary();
  assert.ok(checkConversationSummary(summary)); assert.equal(summary.runCount, 0);
  assert.equal(summary.createdAt, canonical(infoAt)); assert.equal(summary.updatedAt, canonical(infoAt));
  assert.deepEqual(await f.runner.listConversations(), [summary]); assert.deepEqual(await readFile(f.path), f.bytes);
});

test("normal append and rebuild share canonical info/start/end derivation for seconds from the writer", async t => {
  modelFixture(t); t.mock.method(clock, "now", () => seconds);
  const f = await conversationFixture(t), handle = await f.runner.createConversation();
  await handle.sendMessage({ text: "Synthetic input" });
  const terminal = (await observeThroughTurnEnd(handle)).at(-1);
  assert.ok(terminal?.type === "turn.end" && terminal.status === "completed");
  const root = await realpath(f.recordDirectory); await conversationTesting.flush(root, handle.conversationId);
  const path = join(f.recordDirectory, "conversations", `${handle.conversationId}.jsonl`), bytes = await readFile(path);
  const raw = bytes.toString().trim().split("\n").map(line => JSON.parse(line)); assert.ok(raw.every(row => row.at === seconds && checkConversationRecord(row)));
  const rows = await readConversationResults(root, handle.conversationId); assert.equal(rows.length, 2);
  assert.ok(checkConversationInfo(rows[0])); assert.ok(checkConversationRunResult(rows[1]));
  assert.equal(rows[0].createdAt, milliseconds); assert.equal(rows[1].startedAt, milliseconds); assert.equal(rows[1].endedAt, milliseconds);
  const summary = await handle.getSummary(); assert.equal(summary.runCount, 1);
  await conversationTesting.releaseOwner(root); await createConversationRunner(f.options).rebuildConversationResults();
  assert.deepEqual(await readConversationResults(root, handle.conversationId), rows); assert.deepEqual(await readFile(path), bytes);
});

async function twoResults(t: TestContext) {
  const rows = source(milliseconds, milliseconds, milliseconds);
  const second = rows.length + 1;
  const more = [
    { type: "turn.user", message: "Second input" },
    { type: "turn.start", turnSequence: second },
    { type: "turn.end", turnSequence: second, status: "failed", errorCode: "INTERRUPTED", errorMessage: "Interrupted" },
  ].map((payload, i) => {
    const row: unknown = { conversationId: conversationId, sequence: i + second, at: milliseconds, ...payload };
    assert(checkConversationRecord(row)); return row;
  });
  const f = await saved(t, [...rows, ...more]); await f.runner.rebuildConversationResults();
  return { ...f, published: await readConversationResults(f.root, conversationId), original: await readFile(f.resultPath) };
}
const corruptions: Record<string, (rows: ConversationResultLine[]) => void> = {
  empty: rows => { rows.length = 0; },
  "missing info": rows => { rows.shift(); },
  "duplicate info": rows => { rows.splice(1, 0, rows[0]); },
  "info seconds": rows => { Reflect.set(rows[0], "createdAt", seconds); Reflect.set(rows[0], "updatedAt", seconds); },
  "unequal info times": rows => { Reflect.set(rows[0], "updatedAt", "2026-01-01T00:00:00.001Z"); },
  "info identity": rows => { rows[0].conversationId = "other"; },
  "result identity": rows => { rows[1].conversationId = "other"; },
  "start seconds": rows => { Reflect.set(rows[1], "startedAt", seconds); },
  "end seconds": rows => { Reflect.set(rows[1], "endedAt", seconds); },
  "extra result field": rows => { Reflect.set(rows[1], "extra", true); },
  "first input": rows => { Reflect.set(rows[1], "turnSequence", 1); },
  duplicate: rows => { rows.push(rows[2]); },
  order: rows => { [rows[1], rows[2]] = [rows[2], rows[1]]; },
  "summary array": rows => { Reflect.set(rows[1], "summary", []); },
  "summary byte budget": rows => { Reflect.set(rows[1], "summary", { value: "x".repeat(1_000_000) }); },
};
test("replacement rejects invalid derived schema/identity/order/statistics without overwriting the prior collection", async t => {
  const f = await twoResults(t), names = await readdir(join(f.root, "results", "conversations"));
  for (const [name, corrupt] of Object.entries(corruptions)) {
    const candidate = structuredClone(f.published); corrupt(candidate);
    await assert.rejects(replaceConversationResults(f.root, conversationId, candidate), code("INVALID_DATA"), name);
    assert.deepEqual(await readFile(f.resultPath), f.original, name); assert.deepEqual(await readFile(f.path), f.bytes, name);
    assert.deepEqual(await readdir(join(f.root, "results", "conversations")), names, name);
  }
});

for (const corruption of ["schema", "identity", "order", "statistics"] as const) test(`public rebuild rejects illegal derived ${corruption} before publication`, async t => {
  const f = await twoResults(t), observe = ConversationState.prototype.observe;
  const services = corruption === "statistics"
    ? { ...stage2Services, llm: { ...stage2Services.llm, async summarizeAudit() { return Infinity; } } }
    : stage2Services;
  if (corruption !== "statistics") t.mock.method(ConversationState.prototype, "observe", function (this: ConversationState, ...args: Parameters<typeof observe>) {
    const turn = observe.apply(this, args);
    if (!turn) return;
    const terminal = { ...turn.terminal };
    if (corruption === "schema") terminal.at = "not a timestamp";
    if (corruption === "identity") terminal.conversationId = "other";
    if (corruption === "order") terminal.turnSequence = 2;
    return { ...turn, terminal };
  });
  await assert.rejects(rebuildConversationResults({ recordDirectory: f.recordDirectory, services }), code("INVALID_DATA"));
  assert.deepEqual(await readFile(f.resultPath), f.original); assert.deepEqual(await readFile(f.path), f.bytes);
  assert.deepEqual(await readConversationResults(f.root, conversationId), f.published);
});
