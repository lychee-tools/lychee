import { fixtureMetrics, publishedTotals } from "./fixture-summary.ts";
import { jsonObject } from "../record-view.ts";
import type { ConversationRecordOf as RecordOf } from "../record-view.ts";
/** Maintained regressions from independent review: preparation, per-run audit scope, and write evidence. */
import assert from "node:assert/strict";
import { checkedFixtureRecord } from "../record-view.ts";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { FixtureRecord as RunRecord } from "../record-check.ts";
import { checkFixtureRecord as checkRunRecord } from "../record-check.ts";
import type { Conversation } from "../../index.ts";
import { ConversationFile, readConversation } from "../../conversation/files.ts";
import { ConversationState } from "../../conversation/state.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { io } from "../../store/files.ts";
import { stringifyJson } from "../../json.ts";
import { code } from "../fixtures.ts";
import { stage2AuditServices, stage2Services, conversationFixture, conversationRows, modelFixture, until } from "./fixtures.ts";

const at = "2026-01-01T00:00:00.000Z";
const modelCallId = "12345678-1234-4123-8123-123456789abc";
const helperCallId = "22345678-1234-4123-8123-123456789abc";
const transactionId = "32345678-1234-4123-8123-123456789abc", lateTransactionId = "42345678-1234-4123-8123-123456789abc";
const tokens = (inputTokens: number) => ({ inputTokens, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
const jsonl = (rows: readonly RunRecord[]) => rows.map(row => stringifyJson(row) + "\n").join("");
function stream(conversationId = "r00000001") {
  const state = new ConversationState(conversationId), rows: RunRecord[] = [];
  const record = (payload: object): RunRecord => {
    const value = checkedFixtureRecord({ conversationId, sequence: rows.length + 1, at, ...payload });
    assert.ok(checkRunRecord(value), stringifyJson(value)); return value;
  };
  const push = (payload: object): RunRecord => { const value = record(payload); state.observe(value); rows.push(value); return value; };
  const reject = (payload: object) => assert.throws(() => state.fork().observe(record(payload)), code("INVALID_DATA"));
  const start = (message: string): number => {
    const inputSequence = push({ type: "turn.user", message }).sequence;
    push({type:"turn.start",turnSequence:inputSequence,...(!state.lastInstructions?{instructions:"Synthetic system"}:{})});
    return inputSequence;
  };
  push({ type: "conversation.info" }); const inputSequence = start("Original input");
  return { state, rows, record, push, reject, start, inputSequence };
}
type Stream = ReturnType<typeof stream>;
function chatBatch(s:Stream,callId:string,inputTokens?:number){
  s.push({type:"service.audit",service:"chat",event:"chat.request",
    payload:{callId,provider:"fixture",model:"fixture",timeoutMs:1000,instructionsSha256:"a".repeat(64),toolsSha256:"b".repeat(64)}});
  s.push({type:"service.audit",service:"chat",event:"chat.response",
    payload:{callId,status:"completed",elapsedMs:1,...(inputTokens===undefined?{}:{tokenUsage:tokens(inputTokens)})}});
}
function toolRequest(s: Stream, kind: "read" | "write", callId = "native"): void {
  chatBatch(s,modelCallId,10);
  s.push({ type: "tool.request", callId, kind, name: "lookup", arguments: {} });
}
function decide(s: Stream, callId: string, decision: "approve" | "reject"): void {
  s.push({ type: "tool.decision", callIds: [callId], decision });
}
async function save(root: string, s: Stream, tail = ""): Promise<string> {
  const directory = join(root, "conversations"); await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${s.state.conversationId}.jsonl`); await writeFile(path, jsonl(s.rows) + tail, { mode: 0o600 }); return path;
}
async function replay(handle: Conversation, count: number): Promise<RunRecord[]> {
  const controller = new AbortController(), result: RunRecord[] = [];
  try { for await (const row of handle.subscribeRecords({ signal: controller.signal })) { result.push(row); if (result.length === count) return result; } }
  finally { controller.abort(); }
  return assert.fail("Missing records");
}

// Based on the independent reviewer’s approved transaction reproduction: only the
// persisted owner or commit evidence is changed, with the approved tool and terminal kept intact.
for (const evidence of ["consistent", "outcome-only", "wrong-owner", "contradiction"] as const)
  test(`Conversation call ownership and Service-specific statistics: ${evidence}`, async t => {
    const f = await conversationFixture(t), s = stream(), model = modelFixture(t);
    toolRequest(s, "write"); decide(s, "native", "approve");
    const identity = { callId: transactionId, filePath: f.ledgerFile };
    s.push({ type: "storage.beforeTransaction", callId: transactionId, data: { filePath: f.ledgerFile } });
    if (evidence !== "outcome-only") s.push({ type: "storage.beforeCommit", callId: transactionId, data: { filePath: f.ledgerFile, changed: true, before: {}, after: {} } });
    s.push({ type: "storage.afterTransaction", callId: transactionId, data: { filePath: f.ledgerFile, elapsedMs: 1, outcome: "committed" } });
    s.push({ type: "tool.response", callId: "native", status: "completed", result: true  });
    chatBatch(s,helperCallId);
    s.push({ type: "turn.assistant", message: "done" });
    s.push({ type: "turn.end", turnSequence: s.inputSequence, status: "completed" });
    const path = await save(f.recordDirectory, s);
    const handle = await f.runner.getConversation({ conversationId: s.state.conversationId }); assert(handle);
    await f.runner.rebuildConversationResults();
    const summary = await handle.getSummary();
    assert.equal(summary.runCount, 1); assert.equal(publishedTotals(summary).writeStats.commits, 1);
    assert.deepEqual(await replay(handle, s.rows.length), s.rows);
    const resultPath = join(f.recordDirectory, "results", "conversations", `${handle.conversationId}.jsonl`);
    const before = await readFile(resultPath);
    if (evidence === "wrong-owner" || evidence === "contradiction") {
      const invalidRows = s.rows.map(r => {
        if (r.type !== "service.audit") return r;
        if (evidence === "wrong-owner" && r.event === "storage.afterTransaction") return { ...r, service: "llm" };
        if (evidence === "contradiction" && r.event === "storage.beforeCommit") return { ...r, payload: { ...identity, changed: false, sha256: "a".repeat(64) } };
        return r;
      });
      const bytes = jsonl(invalidRows); await writeFile(path, bytes);
      if (evidence === "wrong-owner") {
        await assert.rejects(readConversation(path, handle.conversationId, { services: stage2AuditServices }), { code: "INVALID_DATA" });
        await assert.rejects(replay(handle, s.rows.length), { code: "INVALID_DATA" });
      } else {
        const scan = await readConversation(path, handle.conversationId, { services: stage2AuditServices });
        assert(scan.firstTurnSummaryFault);
        assert.deepEqual(await replay(handle, s.rows.length), invalidRows);
      }
      await assert.rejects(f.runner.rebuildConversationResults(), { code: "INVALID_DATA" });
      assert.equal(await readFile(path, "utf8"), bytes);
      assert.deepEqual(await readFile(resultPath), before);
      assert.deepEqual(await handle.getSummary(), summary);
    } else {
      assert.equal((await readConversation(path, handle.conversationId, { services: stage2AuditServices })).firstTurnSummaryFault, undefined);
    }
    assert.equal(model.calls.length, 0);
  });

for (const scenario of ["unapproved", "group-skipped"] as const)
  test(`a similarly named audit doesn't authorize or count as a write: ${scenario}`, async t => {
    const f = await conversationFixture(t, { configureServices: services => ({ ...services, llm: {
      ...services.llm, audits: { ...services.llm.audits, "storage.afterTransaction": stage2Services.storage.audits["storage.afterTransaction"] },
    } }) }), s = stream(), model = modelFixture(t);
    const storage = { type: "service.audit", service: "llm", event: "storage.afterTransaction",
      payload: { callId: transactionId, filePath: f.ledgerFile, elapsedMs: 1, outcome: "committed" } };
    if (scenario === "group-skipped") {
      const calls = ["first", "second"];
      chatBatch(s,modelCallId);
      for(const callId of calls)s.push({type:"tool.request",callId,name:"lookup",arguments:{},kind:"write"});
      s.push({ type: "tool.decision", callIds: calls, decision: "approve" });
      s.push({ type: "tool.response", callId: "first", status: "failed", result: null  });
    }
    // Preserve a previously published result collection; corrupt only the privately staged raw file.
    const path = await save(f.recordDirectory, s);
    const handle = await f.runner.getConversation({ conversationId: s.state.conversationId }); assert(handle);
    await f.runner.rebuildConversationResults();
    const resultPath = join(f.recordDirectory, "results", "conversations", `${handle.conversationId}.jsonl`), saved = await readFile(resultPath);
    const suffix = scenario === "group-skipped" ? [{ type: "tool.response", callId: "second", status: "skipped",
      result: { name: "Skipped", message: "Synthetic", failedCallId: "first" } }] : [];
    const tail = [storage, ...suffix, { type: "turn.end", turnSequence: s.inputSequence, status: "failed", errorCode: "INTERRUPTED", errorMessage: "Synthetic" }];
    const bytes = jsonl(s.rows) + tail.map((entry, i) => stringifyJson({ ...entry, at, conversationId: handle.conversationId, sequence: s.rows.length + i + 1 }) + "\n").join("");
    await writeFile(path, bytes);
    const observed = await replay(handle, s.rows.length + tail.length);
    assert(!observed.some(row => row.type === "tool.start"));
    assert.deepEqual(await readFile(resultPath), saved);
    await f.runner.rebuildConversationResults();
    assert.equal(publishedTotals(await handle.getSummary()).writeStats.commits, 0);
    assert.equal(await readFile(path, "utf8"), bytes);
    assert.equal(model.calls.length, 0);
  });

test("target recovery isolates a faulted recorder while healthy torn prefixes recover once and keep FIFO", async t => {
  for (const torn of [false, true]) await t.test(`later pending files have torn tails: ${torn}`, async t => {
    const model = modelFixture(t), f = await conversationFixture(t), ids = ["r00000001", "r00000002", "r00000003"];
    const warnings: string[] = []; t.mock.method(process, "emitWarning", (warning: string | Error) => { warnings.push(String(warning)); });
    const sources = ids.map(conversationId => stream(conversationId)), earlier = stream("r00000000");
    // Also preserve a fully recovered predecessor and a partially recovered failed file.
    // In the torn-tail variant, A saves an unknown write closure before its terminal write fails.
    if (torn) toolRequest(sources[0], "write", "fault-pending");
    const earlierPath = await save(f.recordDirectory, earlier);
    for (let i = 1; i < sources.length; i++) sources[i].push({ type: "turn.user", message: `Queued ${i}` });
    const paths: string[] = [];
    for (let i = 0; i < sources.length; i++) paths.push(await save(f.recordDirectory, sources[i], torn && i > 0 ? '{"torn":' : ""));
    await f.runner.rebuildConversationResults();
    const handles = await Promise.all(ids.map(async conversationId => (await f.runner.getConversation({ conversationId }))!));
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), write = io.write;
    let failures = 0;
    const injection = t.mock.method(io, "write", async (handle: Parameters<typeof io.write>[0], bytes: Buffer) => {
      if (bytes.toString().includes(`"conversationId":"${ids[0]}"`) && bytes.toString().includes('"errorCode":"INTERRUPTED"')) {
        failures++; entered.resolve(); await release.promise; throw new Error("Synthetic recovery source-write failure");
      }
      return write(handle, bytes);
    });
    const initial = handles[0].stop(); void initial.catch(() => {});
    try {
      await entered.promise;
      const concurrent = [handles[0].stop(), handles[0].sendMessage({ text: "Must not ACK failed target preparation" })];
      for (const pending of concurrent) void pending.catch(() => {});
      // B/C do not wait for A's failed recovery, even on their first cold commands.
      await Promise.all([handles[1].stop(), handles[2].stop(), handles[1].stop()]);
      assert.equal(model.calls.length, 0);
      release.resolve();
      for (const result of await Promise.allSettled([initial, ...concurrent])) {
        assert.equal(result.status, "rejected"); if (result.status === "rejected") assert.ok(code("IO_FAILED")(result.reason));
      }
    } finally { release.resolve(); injection.mock.restore(); }
    await conversationTesting.drain(await realpath(f.recordDirectory));
    assert.equal(warnings.length, 1, "sweep reports A safely without blocking other recoveries");
    assert.equal(failures, 1, "concurrent commands share the target recovery promise");
    const faultedBytes = await readFile(paths[0]), partialRecovery = await conversationRows(f.recordDirectory, ids[0]);
    assert.deepEqual(partialRecovery.slice(0, sources[0].rows.length), sources[0].rows);
    assert.equal(partialRecovery.filter((row): row is Extract<RecordOf<"turn.end">,{status:"failed"}> => (row.type === "turn.end" && row.status === "failed")).length, 0);
    const closures = partialRecovery.filter((row): row is RecordOf<"tool.response"> => row.type === "tool.response");
    assert.equal(closures.length, torn ? 1 : 0);
    if (torn) assert.equal(jsonObject(closures[0].result).code, "RESULT_UNAVAILABLE");
    // A remains quarantined. Retrying B/C must not repeat their completed recovery.
    let fault: unknown;
    await assert.rejects(handles[0].stop(), cause => { fault = cause; return code("IO_FAILED")(cause); });
    await assert.rejects(handles[0].sendMessage({ text: "Cannot revive A" }), cause => cause === fault);
    await Promise.all([handles[1].stop(), handles[2].stop(), handles[1].stop()]);
    assert.equal(model.calls.length, 0, "cold stop/recovery never runs models or consumes queued inputs");
    for (let i = 1; i < sources.length; i++) {
      const rows = await conversationRows(f.recordDirectory, ids[i]);
      assert.deepEqual(rows.slice(0, sources[i].rows.length), sources[i].rows);
      assert.equal(rows.filter((row): row is Extract<RecordOf<"turn.end">,{status:"failed"}> => (row.type === "turn.end" && row.status === "failed") && row.errorCode === "INTERRUPTED").length, 1);
      assert.equal(rows.filter((row): row is RecordOf<"turn.user"> => row.type === "turn.user").length, 2);
      assert.equal((await handles[i].getSummary()).runCount, 1);
    }
    await Promise.all([handles[1].sendMessage({ text: "New 1" }), handles[2].sendMessage({ text: "New 2" })]);
    for (let i = 1; i < sources.length; i++) await until(f.runner, ids[i], view => view.status === "idle" && !view.pendingInputs.length && view.messages.filter(row => row.type === "turn.user").length === 3);
    assert.deepEqual(model.calls.map(call => call.messages.findLast(row => row.type === "user.message")!.message).sort(), ["New 1", "New 2", "Queued 1", "Queued 2"]);
    for (let i = 1; i < sources.length; i++) {
      const rows = await conversationRows(f.recordDirectory, ids[i]), accepted = rows.filter((row): row is RecordOf<"turn.user"> => row.type === "turn.user"), claimed = rows.filter((row): row is RecordOf<"turn.start"> => row.type === "turn.start");
      assert.deepEqual(claimed.map(row=>accepted.find(input=>input.sequence===row.turnSequence)?.message),["Original input",`Queued ${i}`,`New ${i}`]);
      assert.deepEqual(claimed.map(row => row.turnSequence), accepted.map(row => row.sequence));
      assert.equal((await handles[i].getSummary()).runCount, 3);
      const beforeStop: Buffer = await readFile(paths[i]); await handles[i].stop(); assert.deepEqual(await readFile(paths[i]), beforeStop);
    }
    assert.deepEqual(await readFile(paths[0]), faultedBytes, "retry must not revive or rewrite partially recovered A");
    assert.equal((await handles[0].getSummary()).runCount, 0);
    const earlierRows = await conversationRows(f.recordDirectory, earlier.state.conversationId);
    assert.deepEqual(earlierRows.slice(0, earlier.rows.length), earlier.rows);
    assert.equal(earlierRows.length, earlier.rows.length + 1);
    const ended=earlierRows.at(-1);assert(ended?.type==="turn.end"&&ended.status==="failed"&&ended.errorCode==="INTERRUPTED","successfully recovered predecessors are not recovered again");
    const predecessor = (await f.runner.getConversation({ conversationId: earlier.state.conversationId }))!;
    const beforeStop: Buffer = await readFile(earlierPath); await predecessor.stop(); assert.deepEqual(await readFile(earlierPath), beforeStop);
    await assert.rejects(handles[0].stop(), cause => cause === fault);
  });
});

test("service and Storage IDs are per-run while duplicate checks, global tool IDs and approval history remain enforced", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), s = stream();
  for (const [index, inputTokens] of [3, 7].entries()) {
    if (index) s.start("Second input");
    const inputSequence = s.state.active!.turnSequence, native = `native-${index}`;
    toolRequest(s, "write", native); decide(s, native, "approve");
    const auxiliary = { type: "llm.response", callId: helperCallId, data: { operation: "generate", response: { status: "failed", error: { code: "TRANSPORT", message: `Synthetic ${index}` } }, metadata: { elapsedMs: 1, tokenUsage: tokens(inputTokens) } } };
    s.push(auxiliary); s.push(auxiliary);
    s.reject({ ...auxiliary, data: { ...auxiliary.data, metadata: { elapsedMs: 2, tokenUsage: tokens(inputTokens) } } });
    const before = { type: "storage.beforeTransaction", callId: transactionId, data: { filePath: f.ledgerFile } };
    const committed = { type: "storage.afterTransaction", callId: transactionId, data: { filePath: f.ledgerFile, elapsedMs: 1, outcome: "committed" } };
    s.push(before); s.push(before);
    s.push({ type: "storage.beforeCommit", callId: transactionId, data: { filePath: f.ledgerFile, changed: true, before: {}, after: {} } });
    s.push(committed); s.push(committed);
    s.reject({ ...committed, data: { ...committed.data, outcome: "unchanged" } });
    s.push({ type: "storage.afterTransaction", callId: lateTransactionId, data: { filePath: f.ledgerFile, elapsedMs: 1, outcome: "unchanged" } });
    s.push({ type: "storage.beforeTransaction", callId: lateTransactionId, data: { filePath: f.ledgerFile } });
    s.push({ type: "tool.response", callId: native, status: "completed", result: true  });
    s.push({type:"turn.end",turnSequence:inputSequence,status:"failed",errorCode:"INTERRUPTED",errorMessage:"Synthetic terminal"});
  }
  await save(f.recordDirectory, s); await f.runner.rebuildConversationResults();
  const handle = (await f.runner.getConversation({ conversationId: s.state.conversationId }))!, summary = await handle.getSummary();
  assert.equal(summary.runCount, 2); assert.equal(publishedTotals(summary).tokenUsage.requests, 4); assert.equal(publishedTotals(summary).tokenUsage.inputTokens, 30); assert.equal(publishedTotals(summary).tokenUsage.outputTokens, 8);
  assert.equal(publishedTotals(summary).writeStats.commits, 2); assert.equal(model.calls.length, 0);
  for (const result of summary.results) {
    assert.equal(fixtureMetrics(result.summary).chat.tokenUsage.requests, 1);
    assert.equal(fixtureMetrics(result.summary).llm.tokenUsage.requests, 1);
    assert.equal(fixtureMetrics(result.summary).storage.writeStats.commits, 1);
  }
  assert.deepEqual(await replay(handle, s.rows.length), s.rows);
  await handle.stop(); assert.equal((await handle.getSummary()).runCount, 2, "recovery reads the same valid reused IDs");
  assert.equal(s.state.decisionsByCallId.size, 2); assert.equal(s.state.decisionsByCallId.get("native-0")!.decision, "approve");
  s.start("Third input");
  s.reject({ type: "tool.response", callId: "native-0", status: "completed", result: true  });
  s.reject({ type: "tool.response", callId: "native-0", status: "failed", result: { code: "RESULT_UNAVAILABLE" }  });
  chatBatch(s,modelCallId);
  s.reject({type:"tool.request",callId:"native-0",kind:"write",name:"lookup",arguments:{}});

});

test("completed writes require durable approval; failed closure and historical read success remain legal", async t => {
  for (const decision of [undefined, "reject"] as const) await t.test(`reject completed write without approval; decision: ${decision ?? "missing"}`, async t => {
    const model = modelFixture(t), f = await conversationFixture(t), s = stream(); toolRequest(s, "write");
    if (decision) decide(s, "native", decision);
    const success={type:"tool.response" as const,callId:"native",status:"completed" as const,result:true};
    s.reject(success); assert.equal(s.state.active!.tools.size, 1);
    const path = await save(f.recordDirectory, s); await f.runner.rebuildConversationResults();
    const original = await readFile(path), file = new ConversationFile(path, await readConversation(path, s.state.conversationId, { services: stage2AuditServices }), async () => {});
    await assert.rejects(file.update(() => file.append([success])), code("INVALID_ARGUMENT"));
    assert.deepEqual(await readFile(path), original); assert.equal(file.fault, undefined);
    const corrupted = jsonl([...s.rows, s.record(success)]); await writeFile(path, corrupted);
    const handle = (await f.runner.getConversation({ conversationId: s.state.conversationId }))!;
    await assert.rejects(replay(handle, s.rows.length + 1), code("INVALID_DATA"));
    await assert.rejects(f.runner.rebuildConversationResults(), code("INVALID_DATA"));
    await assert.rejects(handle.stop(), code("INVALID_DATA"));
    assert.equal(await readFile(path, "utf8"), corrupted); assert.equal(model.calls.length, 0);
    assert.equal((await handle.getSummary()).runCount, 0);
  });
  for (const scenario of ["unavailable", "rejected", "stopped", "approved", "approved-stopped", "historical-read"] as const)
    await t.test(`legal closure: ${scenario}`, async t => {
      const model = modelFixture(t), f = await conversationFixture(t), s = stream(), read = scenario === "historical-read";
      toolRequest(s, read ? "read" : "write");
      if (scenario === "rejected") decide(s, "native", "reject");
      if (scenario === "approved" || scenario === "approved-stopped") {
        decide(s, "native", "approve");
      }
      const stopped = scenario === "stopped" || scenario === "approved-stopped";
      const completed = read || scenario === "approved" || scenario === "approved-stopped";
      s.push({type:"tool.response",callId:"native",...(completed?{status:"completed",result:true}:
        {status:stopped?"skipped":"failed",result:{code:scenario==="rejected"?"REJECTED":stopped?"STOPPED":"RESULT_UNAVAILABLE"}})});
      s.push(stopped ? { type: "turn.end", turnSequence: s.inputSequence, status: "stopped" }
        : { type: "turn.end", turnSequence: s.inputSequence, status: "failed", errorCode: "INTERRUPTED", errorMessage: "Synthetic terminal" });
      await save(f.recordDirectory, s); await f.runner.rebuildConversationResults();
      const handle = (await f.runner.getConversation({ conversationId: s.state.conversationId }))!;
      assert.deepEqual(await replay(handle, s.rows.length), s.rows); await handle.stop();
      assert.equal((await handle.getSummary()).runCount, 1); assert.equal(model.calls.length, 0);
    });
});
