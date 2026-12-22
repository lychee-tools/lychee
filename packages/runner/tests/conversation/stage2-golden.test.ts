import { fixtureMetrics } from "./fixture-summary.ts";
/** Synthetic Conversation history and its golden derived results, alongside independent Job history. */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { hangGuardMs } from "../hang-guard.ts";
import { createJobRunner, createConversationReader, rebuildConversationResults, type Conversation, type ConversationRecord } from "../../index.ts";
import { stringifyJson } from "../../json.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { stage2Services, answer, conversationFixture, modelFixture, until } from "./fixtures.ts";

const conversationId = "r00000001", badId = "r00000002", jobId = "fixture-job", runId = "r00000003";
const bytes = (name: string) => readFile(new URL(`../fixtures/conversation-stage2/${name}.jsonl`, import.meta.url));
const rows = (buffer: Buffer): ConversationRecord[] => buffer.toString().trimEnd().split("\n").map(line => JSON.parse(line));
async function copy(root: string, fixture: string, path: string) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, await bytes(fixture), { mode: 0o600 });
  return target;
}
async function mixedRoot(t: TestContext, source = "conversation.raw", published = "conversation.published") {
  const f = await conversationFixture(t), root = f.recordDirectory;
  const [raw, result, job, jobResult] = await Promise.all([
    copy(root, source, `conversations/${conversationId}.jsonl`), copy(root, published, `results/conversations/${conversationId}.jsonl`),
    copy(root, "job.raw", `jobs/${jobId}/${runId}.jsonl`), copy(root, "job.published", `results/jobs/${jobId}.jsonl`),
  ]);
  const handle = await f.runner.getConversation({ conversationId: conversationId }); assert(handle);
  return { ...f, raw, result, job, jobResult, handle };
}
async function replay(handle: Pick<Conversation, "subscribeRecords">, count: number) {
  const records = [];
  for await (const row of handle.subscribeRecords({ signal: AbortSignal.timeout(hangGuardMs) })) {
    records.push(row); if (records.length === count) break;
  }
  assert.equal(records.length, count);
  return records;
}

test("stage 2 mixed history replays exactly and independently rebuilds identical published bytes", async t => {
  const f = await mixedRoot(t), raw = await bytes("conversation.raw"), expected = rows(raw);
  assert.deepEqual(await replay(f.handle, expected.length), expected);
  const readOnly = await createConversationReader({ recordDirectory: f.recordDirectory }).getConversation({ conversationId });
  assert(readOnly);
  assert.deepEqual(await replay(readOnly, expected.length), expected);
  const published = await f.handle.getSummary();
  assert.equal(published.runCount, 1);
  assert.equal(published.latestResult && fixtureMetrics(published.latestResult.summary).chat.tokenUsage.incompleteRequests, 2);
  assert.equal(published.latestResult && fixtureMetrics(published.latestResult.summary).storage.writeStats.commits, 1);
  assert.equal((await createJobRunner({ recordDirectory: f.recordDirectory, services: {} }).getRunResult(runId))?.status, "completed");
  await f.runner.rebuildConversationResults();
  assert.deepEqual(await readOnly.getSummary(), published);
  assert.deepEqual(await readFile(f.raw), raw);
  assert.deepEqual(await readFile(f.result), await bytes("conversation.published"));
  assert.deepEqual(await readFile(f.job), await bytes("job.raw"));
  assert.deepEqual(await readFile(f.jobResult), await bytes("job.published"));
});

test("a synthetic collection of 330 legacy-shaped results is still readable without rewriting", async t => {
  const f = await mixedRoot(t);
  const [info, sample] = (await bytes("conversation.published")).toString().trimEnd().split("\n").map(line => JSON.parse(line));
  const results = Array.from({ length: 330 }, (_, index) => ({ ...sample, turnSequence: 2 + index * 6 }));
  const encoded = [info, ...results].map(row => JSON.stringify(row) + "\n").join("");
  await writeFile(f.result, encoded);
  const reader = createConversationReader({ recordDirectory: f.recordDirectory });
  const handle = await reader.getConversation({ conversationId: conversationId }); assert(handle);
  assert.deepEqual(await handle.listRunResults(), results);
  assert.equal((await reader.listConversations())[0].runCount, 330);
  assert.equal(await readFile(f.result, "utf8"), encoded);
});

test("cold stop closes the interrupted turn without replaying or claiming the pending turn", async t => {
  const f = await mixedRoot(t), model = modelFixture(t), expected = rows(await bytes("conversation.raw"));
  await f.handle.stop(); await conversationTesting.flush(f.recordDirectory, conversationId);
  const actual = rows(await readFile(f.raw));
  assert.deepEqual(actual.slice(0, -1), expected);
  assert.deepEqual(actual.at(-1), { conversationId: conversationId, sequence: expected.length + 1, at: actual.at(-1)!.at,
    type: "turn.end", turnSequence: 18, status: "failed", errorCode: "INTERRUPTED", errorMessage: "The previous turn was interrupted and was not retried." });
  const latest = (await f.handle.getSummary()).latestResult;
  assert.equal(latest?.turnSequence, 18);
  assert.equal(fixtureMetrics(latest.summary).chat.tokenUsage.incompleteRequests, 1);
  assert.equal(model.calls.length, 0);
});

test("stage 2 rejects a bad record line on subscription and rebuild", async t => {
  const fixture = "conversation.bad-line";
  const f = await conversationFixture(t), raw = await copy(f.recordDirectory, fixture, `conversations/${badId}.jsonl`);
  const handle = await f.runner.getConversation({ conversationId: badId }); assert(handle);
  await assert.rejects(replay(handle, 100), { code: "INVALID_DATA" });
  await assert.rejects(rebuildConversationResults({ recordDirectory: f.recordDirectory, services: stage2Services }), { code: "INVALID_DATA" });
  assert.deepEqual(await readFile(raw), await bytes(fixture));
});

test("rebuild validates an unfinished turn's declaration without reducing its contradictory evidence", async t => {
  const fixture = "conversation.bad-storage", raw = await bytes(fixture);
  const f = await conversationFixture(t);
  const source = await copy(f.recordDirectory, fixture, `conversations/${badId}.jsonl`);
  const handle = await f.runner.getConversation({ conversationId: badId }); assert(handle);
  assert.deepEqual(await replay(handle, rows(raw).length), rows(raw));
  const rebuild = () => rebuildConversationResults({ recordDirectory: f.recordDirectory, services: stage2Services });
  await rebuild();
  assert.deepEqual(await handle.listRunResults(), []);
  assert.deepEqual(await readFile(source), raw);

  // The incomplete turn still contains stored audits, so shape mismatches are not skipped.
  const path = join(f.recordDirectory, "results", "conversations", `${badId}.jsonl`), previous = await readFile(path);
  const mismatch = raw.toString().replace('"elapsedMs":1,"outcome":"unchanged"', '"outcome":"unchanged"');
  assert.notEqual(mismatch, raw.toString());
  await writeFile(source, mismatch);
  assert.deepEqual(await replay(handle, rows(raw).length), rows(Buffer.from(mismatch)));
  await assert.rejects(rebuild(), { code: "INVALID_DATA" });
  assert.equal(await readFile(source, "utf8"), mismatch);
  assert.deepEqual(await readFile(path), previous);
});

test("stage 2 separates bad derived usage from raw replay; rebuild leaves the old collection in place", async t => {
  const f = await mixedRoot(t, "conversation.bad-usage"), raw = await bytes("conversation.bad-usage");
  assert.deepEqual(await replay(f.handle, rows(raw).length), rows(raw));
  await assert.rejects(rebuildConversationResults({ recordDirectory: f.recordDirectory, services: stage2Services }), { code: "INVALID_DATA", phase: "conversation.summary_usage" });
  assert.deepEqual(await readFile(f.result), await bytes("conversation.published"));
  assert.deepEqual(await readFile(f.raw), raw);
});

test("invalid native chat usage is replayable but cannot replace a published collection", async t => {
  const f = await mixedRoot(t), published = await readFile(f.result);
  const expected = rows(await readFile(f.raw));
  const reply = expected.find(row => row.type === "service.audit" && row.service === "chat" && row.event === "chat.response");
  assert(reply?.type === "service.audit" && reply.payload && typeof reply.payload === "object");
  const tokenUsage = { inputTokens: 1, outputTokens: 0, cacheReadTokens: 2 };
  Object.assign(reply.payload, { tokenUsage, extension: [null, -0] });
  const raw = Buffer.from(expected.map(row => stringifyJson(row)).join("\n") + "\n");
  await writeFile(f.raw, raw);
  assert.deepEqual(await replay(f.handle, expected.length), expected);
  await assert.rejects(rebuildConversationResults({ recordDirectory: f.recordDirectory, services: stage2Services }),
    { code: "INVALID_DATA", phase: "conversation.summary_usage" });
  assert.deepEqual(await readFile(f.raw), raw);
  assert.deepEqual(await readFile(f.result), published);
});

test("stage 2 reader leaves Service-specific interpretation of safe historical JSON to the host", async t => {
  const f = await mixedRoot(t, "conversation.raw", "conversation.bad-published");
  const summary = await f.handle.getSummary();
  assert.equal(summary.runCount, 1);
  assert.deepEqual(await f.runner.listConversations(), [summary]);
  const raw = await bytes("conversation.raw");
  assert.deepEqual(await replay(f.handle, rows(raw).length), rows(raw));
  assert.deepEqual(await readFile(f.result), await bytes("conversation.bad-published"));
  assert.deepEqual(await readFile(f.raw), raw);
});

test("offline live stage 2 keeps the audit-before-projection order and usage", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), handle = await f.runner.createConversation();
  model.reply = () => answer("Synthetic output");
  await handle.sendMessage({ text: "Synthetic input" });
  await until(f.runner, handle.conversationId, view => view.status === "idle");
  const result = await handle.getSummary(), latest = result.latestResult;
  assert.equal(latest?.status, "completed");
  assert.deepEqual(fixtureMetrics(latest.summary).chat.tokenUsage, { requests: 1, incompleteRequests: 0, inputTokens: 10, outputTokens: 2,
    cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
  const raw = rows(await readFile(join(f.recordDirectory, "conversations", `${handle.conversationId}.jsonl`)));
  assert.deepEqual(raw.map(row => row.type === "service.audit" ? row.event : row.type),
    ["conversation.info", "turn.user", "turn.start", "chat.request", "chat.response", "turn.assistant", "turn.end"]);
  assert.deepEqual(await replay(handle, raw.length), raw);
});
