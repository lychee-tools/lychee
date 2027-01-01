import { recordsJsonl } from "../record-view.ts";
import { event, number, payload as auditPayload, text } from "../fixtures/audit-events.ts";
import { getSummary } from "./fixtures.ts";
/** Strict derived format: invalid summaries fail without raw fallback or implicit repair; rebuild is explicit. */
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { hangGuardMs } from "../hang-guard.ts";
import { createService, type AuditCallback, type AuditEntryOf, type ChatModel } from "@lychee-tools/contract";
import { chatFailure, chatRequest, chatSuccess } from "../fixtures/chat.ts";
import { summarizeChatAudit } from "../fixtures/usage.ts";
import { createConversationReader, createConversationRunner, rebuildConversationResults, type ConversationRecord } from "../../index.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { io } from "../../store/files.ts";
import { code, isRawConversationPath } from "../fixtures.ts";
import { conversationFixture } from "./fixtures.ts";

const jsonl = (rows: unknown[]) => recordsJsonl(rows);
async function sourceFixture(t: TestContext) {
  const f = await conversationFixture(t), runId = "r00000001", at = "2026-01-01T00:00:00.000Z";
  const rows = [
    { type: "conversation.info" },
    { type: "turn.user", message: "A" },
    { type: "turn.start", turnSequence: 2, instructions: f.options.instructions },
    { type: "turn.user", message: "B" },
    { type: "turn.end", turnSequence: 2, status: "failed", errorCode: "INTERRUPTED", errorMessage: "Interrupted" },
    { type: "turn.start", turnSequence: 4 },
    { type: "turn.end", turnSequence: 4, status: "failed", errorCode: "INTERRUPTED", errorMessage: "Interrupted" },
  ].map((row, i) => ({ conversationId: runId, sequence: i + 1, at, ...row }));
  await mkdir(join(f.recordDirectory, "conversations"), { recursive: true, mode: 0o700 });
  const sourcePath = join(f.recordDirectory, "conversations", `${runId}.jsonl`), indexPath = join(f.recordDirectory, "results", "conversations", `${runId}.jsonl`);
  await writeFile(sourcePath, jsonl(rows), { mode: 0o600 }); await f.runner.rebuildConversationResults();
  const expected = await getSummary(f.runner, runId);
  const index = (await readFile(indexPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  return { ...f, runId, sourcePath, indexPath, expected, index };
}

for (const corruption of ["missing", "empty", "json", "tail", "wrong-id", "missing-field", "extra-field", "old-info", "old-turn", "old-terminal",
  "missing-info", "duplicate-info", "duplicate-turn", "conflicting-turn", "out-of-order", "first-input", "unsafe-input", "status", "date", "summary-array", "summary-byte-budget"] as const) {
  test(`strict ${corruption} summary is rejected read-only until explicit rebuild`, async t => {
    const f = await sourceFixture(t), rows = structuredClone(f.index);
    if (corruption === "missing") await rm(f.indexPath);
    else if (corruption === "empty") await writeFile(f.indexPath, "");
    else if (corruption === "json") await writeFile(f.indexPath, "bad\n");
    else if (corruption === "tail") await appendFile(f.indexPath, '{"torn":');
    else {
      if (corruption === "wrong-id") rows[1].conversationId = "r99999999";
      if (corruption === "missing-field") delete rows[0].createdAt;
      if (corruption === "extra-field") rows[1].pendingInputCount = 0;
      if (corruption === "old-info") Object.assign(rows[0], { sourceSequence: 2, sourceBytes: 300 });
      if (corruption === "old-turn") rows[1].sourceBytes = 500;
      if (corruption === "old-terminal") rows[1].terminalSequence = 5;
      if (corruption === "missing-info") rows.shift();
      if (corruption === "duplicate-info") rows.splice(1, 0, rows[0]);
      if (corruption === "duplicate-turn") rows.push(rows[2]);
      if (corruption === "conflicting-turn") {
        const { type, conversationId, turnSequence, startedAt, endedAt, summary } = rows[2];
        rows.push({ type, conversationId, turnSequence, startedAt, endedAt, summary, status: "stopped" });
      }
      if (corruption === "out-of-order") rows.reverse();
      if (corruption === "first-input") rows[1].turnSequence = 1;
      if (corruption === "unsafe-input") rows[2].turnSequence = Number.MAX_SAFE_INTEGER + 1;
      if (corruption === "status") rows[1].status = "running";
      if (corruption === "date") rows[1].endedAt = "2026-02-31T00:00:00.000Z";
      if (corruption === "summary-array") rows[1].summary = [];
      if (corruption === "summary-byte-budget") rows[1].summary = { value: "x".repeat(1_000_000) };
      await writeFile(f.indexPath, jsonl(rows));
    }
    const index = await readFile(f.indexPath).catch(() => null), source = await readFile(f.sourcePath);
    const open = io.open; let rawOpens = 0;
    const mock = t.mock.method(io, "open", (...args: Parameters<typeof io.open>) => {
      if (isRawConversationPath(args[0])) rawOpens++;
      return open(...args);
    });
    for (let i = 0; i < 2; i++) {
      await assert.rejects(getSummary(f.runner, f.runId), code("INVALID_DATA"));
      if (corruption === "missing") assert.deepEqual(await f.runner.listConversations(), []);
      else await assert.rejects(f.runner.listConversations(), code("INVALID_DATA"));
    }
    assert.equal(rawOpens, 0); mock.mock.restore();
    assert.deepEqual(await readFile(f.indexPath).catch(() => null), index); assert.deepEqual(await readFile(f.sourcePath), source);
    await f.runner.rebuildConversationResults();
    assert.deepEqual(await getSummary(f.runner, f.runId), f.expected);
    assert.equal(await readFile(f.indexPath, "utf8"), jsonl(f.index));
    assert.deepEqual(await readFile(f.sourcePath), source);
  });
}

test("queued inputs retain their immutable FIFO identities without raw progress fields", async t => {
  const f = await sourceFixture(t);
  assert.deepEqual(Object.keys(f.index[0]).sort(), ["conversationId", "createdAt", "type", "updatedAt"]);
  assert.deepEqual(Object.keys(f.index[1]).sort(), ["conversationId", "endedAt", "errorCode", "errorMessage", "startedAt", "status", "summary", "turnSequence", "type"]);
  assert.deepEqual(f.index.slice(1).map(row => row.turnSequence), [2, 4]);
  assert.equal(f.expected!.runCount, 2);
});

test("strict summaries validate each result without folding metrics across turns", async t => {
  const f = await sourceFixture(t);
  const max = Number.MAX_SAFE_INTEGER;
  for (const row of f.index.slice(1)) {
    row.summary.chat.tokenUsage.requests = max;
    row.summary.storage.writeStats.commits = max;
  }
  await writeFile(f.indexPath, jsonl(f.index));
  const result = await getSummary(f.runner, f.runId);
  assert.ok(result);
  assert.deepEqual(result.results, f.index.slice(1));
  assert.deepEqual(await f.runner.listConversations(), [result]);
});

test("live invalid chat usage preserves completed raw turns and blocks subsequent summary publication", async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "runner-live-usage-")));
  const recordDirectory = join(parent, "history");
  t.after(async () => {
    try { await conversationTesting.releaseOwner(recordDirectory); }
    finally { await rm(parent, { recursive: true, force: true }); }
  });
  const good = { inputTokens: 5, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 2, reasoningTokens: 2 };
  const bad = { ...good, cacheWriteTokens: 100 };
  const extension = { samples: [null, { text: "Offline", signed: -0 }] };
  const extensionFields = { extension: auditPayload({ samples: { type: "array", items: { anyOf: [
    { type: "null" }, auditPayload({ text, signed: number }, ["text", "signed"]),
  ] } } }, ["samples"]) };
  const boundaryAudits = {
    "chat.request": event("Started a scripted call with extension evidence.",
      auditPayload({ ...chatRequest.properties, ...extensionFields }, [...chatRequest.required, "extension"])),
    "chat.response": event("Finished a scripted call with extension evidence.", { anyOf: [
      auditPayload({ ...chatSuccess.properties, ...extensionFields }, [...chatSuccess.required, "extension"]),
      auditPayload({ ...chatFailure.properties, ...extensionFields }, [...chatFailure.required, "extension"]),
    ] }),
  };
  type Entry = AuditEntryOf<typeof boundaryAudits>;
  let attempts = 0;
  const reduced: string[] = [], rejected: unknown[] = [];
  const chat = createService({
    description: "Synthetic chat with one invalid provider report", audits: boundaryAudits,
    async summarizeAudit(entries: AsyncIterable<Entry>) {
      const native = await Array.fromAsync(entries);
      assert.equal(native.length, 2);
      const response = native[1];
      assert(response.event === "chat.response");
      assert(Object.isFrozen(response.payload.extension.samples[1]));
      const durable = parse(await readFile(rawPath)).at(-1);
      assert(durable?.type === "turn.end" && durable.status === "completed");
      reduced.push(response.payload.callId);
      try { return await summarizeChatAudit((async function* () { yield* native; })()); }
      catch (cause) { rejected.push(cause); throw cause; }
    },
    async clientFactory(audit: AuditCallback<Entry>): Promise<ChatModel & AsyncDisposable> {
      return {
        async chat() {
          const turn = ++attempts, callId = `local-${turn}`;
          await audit({ event: "chat.request", payload: { callId, provider: "fixture", model: "synthetic", timeoutMs: 1,
            instructionsSha256: "a".repeat(64), toolsSha256: "b".repeat(64), extension } });
          const payload = { callId, status: "completed" as const, elapsedMs: 1,
            tokenUsage: turn === 2 ? bad : good, extension: structuredClone(extension) };
          await audit({ event: "chat.response", payload });
          payload.extension.samples[1] = { text: "producer-side mutation", signed: 0 };
          return { status: "completed", output: [{ type: "message", id: `answer_${turn}`, role: "assistant",
            content: [{ type: "output_text", text: `Synthetic answer ${turn}` }] }] };
        },
        async [Symbol.asyncDispose]() {},
      };
    },
  });
  const runner = createConversationRunner({ recordDirectory, instructions: "Synthetic instructions", services: { chat } });
  const handle = await runner.createConversation(), { conversationId } = handle;
  const rawPath = join(recordDirectory, "conversations", `${conversationId}.jsonl`);
  const publishedPath = join(recordDirectory, "results", "conversations", `${conversationId}.jsonl`);
  function parse(bytes: Buffer): ConversationRecord[] {
    return bytes.toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  }
  const stop = new AbortController();
  const live = handle.subscribeRecords({ signal: AbortSignal.any([stop.signal, AbortSignal.timeout(hangGuardMs)]) })[Symbol.asyncIterator]();
  async function completeTurn(turn: number) {
    await handle.sendMessage({ text: `Synthetic input ${turn}` });
    for (;;) {
      const next = await live.next();
      assert(!next.done, `No recorded terminal for turn ${turn}`);
      if (next.value.type === "turn.end") {
        assert.equal(next.value.status, "completed");
        await conversationTesting.flush(recordDirectory, conversationId);
        return;
      }
    }
  }
  let published: Buffer;
  try {
    await completeTurn(1);
    assert.equal((await handle.getSummary()).latestResult?.status, "completed");
    published = await readFile(publishedPath);
    await completeTurn(2);
    assert.equal(rejected.length, 1);
    assert.match(String(rejected[0]), /Invalid synthetic token subsets/);
    assert.deepEqual(await readFile(publishedPath), published);
    await completeTurn(3);
    assert.deepEqual(await readFile(publishedPath), published);
  } finally {
    stop.abort(); await live.return?.();
  }
  assert.deepEqual(reduced, ["local-1", "local-2"]);
  const raw = await readFile(rawPath), expected = parse(raw);
  assert.deepEqual(expected.filter(row => row.type === "turn.end").map(row => row.status), ["completed", "completed", "completed"]);
  await conversationTesting.releaseOwner(recordDirectory);
  const cold = await createConversationReader({ recordDirectory }).getConversation({ conversationId });
  assert(cold);
  const replay = [];
  for await (const row of cold.subscribeRecords({ signal: AbortSignal.timeout(hangGuardMs) })) {
    replay.push(row);
    if (replay.length === expected.length) break;
  }
  assert.deepEqual(replay, expected);
  const audit = replay.filter(row => row.type === "service.audit");
  assert.equal(audit.length, 6);
  for (const { payload } of audit) {
    assert(payload && typeof payload === "object" && "extension" in payload);
    assert.deepEqual(payload.extension, extension);
  }
  assert.equal((await cold.getSummary()).runCount, 1);
  await assert.rejects(rebuildConversationResults({ recordDirectory, services: { chat: { audits: boundaryAudits, summarizeAudit: summarizeChatAudit } } }),
    { code: "INVALID_DATA", phase: "conversation.summary_usage" });
  assert.deepEqual(await readFile(rawPath), raw);
  assert.deepEqual(await readFile(publishedPath), published);
  assert.equal(attempts, 3);
});
