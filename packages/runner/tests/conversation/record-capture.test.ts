/** Dedicated IO/capture optimization checks. Synthetic records only; no execution/services. */
import { createConversationRunner, stage2AuditServices } from "./fixtures.ts";
import assert from "node:assert/strict";
import { appendFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { checkCapturedConversationRecord, type ConversationRecord } from "../../conversation/contracts.ts";
import { checkFixtureRecord as checkRunRecord, type FixtureRecord as RunRecord } from "../record-check.ts";
import * as publicRunner from "../../index.ts";
import { ConversationFile, readConversation } from "../../conversation/files.ts";
import { maxRecordLineBytes } from "../../store/files.ts";
import { conversationJson } from "../../conversation/json.ts";
import { ConversationState, type ConversationObservation, type ConversationPayload, type ToolArgumentAdmission } from "../../conversation/state.ts";
import { io } from "../../store/files.ts";
import { subscribeFileRecords } from "../../store/subscription.ts";
import { stringifyJson } from "../../json.ts";
import { copyJson } from "../../value.ts";

const at = "2026-01-01T00:00:00.000Z", conversationId = "capture1";
const jsonl = (rows: readonly unknown[]) => rows.map(row => stringifyJson(row) + "\n").join("");
const input: ConversationPayload[] = [
  { type: "conversation.info" }, { type: "turn.user", message: "Synthetic input" },
  { type: "turn.start", turnSequence: 2, instructions: "Synthetic system" },
];
const failed: ConversationPayload = { type: "turn.end", turnSequence: 2, status: "failed", errorCode: "INTERRUPTED", errorMessage: "Synthetic interruption" };
const probe = () => JSON.parse('{"captureProbe":true,"zero":-0,"__proto__":{"preserved":true},"text":"中文🙂\\n"}');
const log = (): Extract<ConversationPayload, {type:"runner.log"}> => ({ type: "runner.log", level: "info", event: "Synthetic fact", payload: probe() });
function rows(payloads: readonly ConversationPayload[]) { return payloads.map((payload, i) => ({ ...payload, conversationId: conversationId, sequence: i + 1, at })); }
async function root(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "runner-record-capture-")));
  t.after(() => rm(root, { recursive: true, force: true })); return root;
}
async function saved(t: TestContext, payloads: readonly ConversationPayload[] = [...input, log(), failed], suffix = "") {
  const directory = await root(t), folder = join(directory, "conversations"), path = join(folder, `${conversationId}.jsonl`);
  await mkdir(folder, { mode: 0o700 }); const bytes = jsonl(rows(payloads)) + suffix;
  await writeFile(path, bytes, { mode: 0o600 });
  return { root: directory, folder, path, bytes };
}
function code(expected: string) { return (cause: unknown) => publicRunner.RunnerError.is(cause) && cause.code === expected; }
function captureCounter(t: TestContext) {
  const original = Object.getOwnPropertyDescriptors; let count = 0;
  t.mock.method(Object, "getOwnPropertyDescriptors", (value: object) => {
    const descriptors = original(value);
    if (Object.hasOwn(descriptors, "captureProbe")) count++;
    return descriptors;
  });
  return () => count;
}
function assertProbe(data: unknown) {
  const value = data as { zero: number; __proto__: { preserved: boolean }; text: string };
  assert(Object.is(value.zero, -0)); assert.equal(Object.getPrototypeOf(value), null);
  assert.equal(Object.hasOwn(value, "__proto__"), true); assert.equal(value.__proto__.preserved, true);
  assert.equal(value.text, "中文🙂\n");
}

test("captured helper performs schema/local checks without another capture or public export", t => {
  const captured: unknown = conversationJson({ conversationId: conversationId, sequence: 2, at, type: "runner.log", level: "info", event: "fact", payload: probe() }, maxRecordLineBytes);
  const count = captureCounter(t);
  assert(checkCapturedConversationRecord(captured)); assert.equal(count(), 0);
  assert.equal("checkCapturedConversationRecord" in publicRunner, false);
  assert(captured.type === "runner.log"); assertProbe(captured.payload);
  assert(checkRunRecord(captured)); assert.equal(count(), 1, "untrusted entry still captures its input");
  const receipt = { conversationId: conversationId, sequence: 2, at, type: "service.audit", service: "receipts", event: "receipts.response", payload: {
    callId: "c1", operation: "list", request: {}, metadata: { elapsedMs: 1 }, response: { status: "completed", result: ["b.pdf", "a.pdf"] },
  } };
  assert.equal(checkCapturedConversationRecord(copyJson(receipt)), true, "auxiliary payloads are generic JSON");
  assert.equal(checkCapturedConversationRecord(copyJson({ ...receipt, extra: true })), false);
});

test("untrusted check retains getter/proxy/prototype, Unicode, nonfinite and tree boundaries", () => {
  const base = { runId: "r1", sequence: 2, at, type: "job.log", level: "info", event: "fact" };
  let callbacks = 0;
  const getter = { ...base, get payload() { callbacks++; return 1; } };
  const proxy = new Proxy(base, { ownKeys() { callbacks++; throw new Error("must not execute"); } });
  const nestedProxy = new Proxy({}, { getPrototypeOf() { callbacks++; throw new Error("must not execute"); } });
  const inherited = Object.assign(Object.create({ injected: true }), base);
  const hidden = Object.defineProperty({ ...base }, "hidden", { value: 1 });
  const circular: unknown[] = []; circular.push(circular);
  for (const value of [getter, proxy, inherited, hidden, { ...base, payload: nestedProxy },
    ...[Infinity, -Infinity, NaN, "\ud800", { "\ud800": 1 }, circular, () => {}, BigInt(1)].map(payload => ({ ...base, payload }))]) {
    assert.equal(checkRunRecord(value), false);
  }
  let boundary: unknown = null;
  for (let i = 0; i < 254; i++) boundary = [boundary];
  assert.equal(checkRunRecord({ ...base, payload: { value: boundary } }), true, "deepest node is exactly depth 256");
  assert.equal(checkRunRecord({ ...base, payload: { value: [boundary] } }), false);
  // Root + envelope scalars + payload object + data array + 999,991 leaves = one million nodes.
  const wide = new Array(999_991).fill(null);
  assert.equal(checkRunRecord({ ...base, payload: { value: wide } }), true);
  wide.push(null); assert.equal(checkRunRecord({ ...base, payload: { value: wide } }), false);
  assert.equal(callbacks, 0);
});

test("append captures once, serializes full envelope once and passes live admission evidence", async t => {
  const directory = await root(t), file = await ConversationFile.create(directory, conversationId, async () => {}, stage2AuditServices);
  await file.update(() => file.append(input.slice(1)));
  const original = JSON.stringify, sizes: string[] = [], observe = ConversationState.prototype.observe;
  let payloadSerializations = 0, envelopeSerializations = 0;
  t.mock.method(JSON, "stringify", (value: unknown, ...args: unknown[]) => {
    if (value && typeof value === "object" && "type" in value && value.type === "runner.log") {
      if ("conversationId" in value) envelopeSerializations++; else payloadSerializations++;
    }
    const text = Reflect.apply(original, JSON, [value, ...args]);
    if (value && typeof value === "object" && "type" in value && value.type === "runner.log") sizes.push(text);
    return text;
  });
  const admissions: ReadonlyMap<string, ToolArgumentAdmission> = new Map();
  const observations: ConversationObservation[] = [];
  t.mock.method(ConversationState.prototype, "observe", function(this: ConversationState, value: ConversationRecord, options: ConversationObservation = {}) {
    observations.push(options); return observe.call(this, value, options);
  });
  const count = captureCounter(t), payload = log();
  const appended = await file.update(() => file.append([payload], admissions));
  assert.equal(count(), 1); assert.equal(payloadSerializations, 1); assert.equal(envelopeSerializations, 1);
  assert.equal(observations.length, 1); assert.equal(observations[0].live, true); assert.equal(observations[0].toolAdmissions, admissions);
  assert(appended[0].type==="runner.log");assertProbe(appended[0].payload);
  const bytes = await readFile(file.path), serialized = sizes.at(-1)!;
  assert(bytes.toString().endsWith(serialized + "\n")); assert(serialized.includes('"zero":-0'));
  assert(Buffer.byteLength(serialized) > serialized.length, "limit counts UTF-8 bytes, not characters");
  (payload.payload as { zero: number }).zero = 9;
  assertProbe(appended[0].payload);
});

test("payload capture and precise post-metadata byte caps both reject before any group write", async t => {
  const directory = await root(t), file = await ConversationFile.create(directory, conversationId, async () => {}, stage2AuditServices);
  await file.update(() => file.append(input.slice(1)));
  const before = await readFile(file.path), state = file.state, byteLength = Buffer.byteLength;
  for (const stage of ["payload", "metadata"] as const) {
    let measured = 0;
    const mocked = t.mock.method(Buffer, "byteLength", (value: Parameters<typeof Buffer.byteLength>[0], encoding?: BufferEncoding) => {
      if (typeof value === "string" && value.includes('"captureProbe"') && (stage === "payload" || value.includes('"conversationId"'))) {
        measured++; return maxRecordLineBytes + 1;
      }
      return byteLength(value, encoding);
    });
    await assert.rejects(file.update(() => file.append([{ type: "turn.user", message: "prevalidated" }, log()])), code("INVALID_ARGUMENT"));
    mocked.mock.restore(); assert.equal(measured, 1); assert.equal(file.state, state); assert.equal(file.fault, undefined);
    assert.deepEqual(await readFile(file.path), before);
  }
});

test("scan captures every decoded tree once; summaries default to [] and rebuild explicitly collects", async t => {
  const f = await saved(t, [...input, log(), failed], '{"unfinished":');
  const count = captureCounter(t), observe = ConversationState.prototype.observe;
  let captured: ConversationRecord | undefined;
  t.mock.method(ConversationState.prototype, "observe", function(this: ConversationState, value: ConversationRecord, options?: ConversationObservation) {
    assert.equal(options, undefined, "disk observation is historical");
    if (value.type === "runner.log") captured = value;
    return observe.call(this, value, options);
  });
  const scan = await readConversation(f.path, conversationId, { services: stage2AuditServices });
  assert.equal(count(), 1); assert(captured?.type === "runner.log"); assertProbe(captured.payload);
  assert.deepEqual(scan.results, []); assert.equal(scan.partial, true); assert.equal(scan.firstTurnSummaryFault, undefined);
  assert.equal(scan.bytes, Buffer.byteLength(f.bytes.slice(0, f.bytes.lastIndexOf("\n") + 1)));
  const collected = await readConversation(f.path, conversationId, { services: stage2AuditServices, collectResults: true });
  assert.deepEqual(collected.results.map(row => row.type), ["conversation.info", "run.result"]);
  const runner = createConversationRunner({ recordDirectory: f.root, instructions: "Synthetic system", ledgerFile: join(f.root, "unused.yaml") });
  await runner.rebuildConversationResults();
  const derived = await readFile(join(f.root, "results", "conversations", `${conversationId}.jsonl`), "utf8");
  assert.deepEqual(derived.trim().split("\n").map(row => JSON.parse(row)), JSON.parse(JSON.stringify(collected.results)));
  assert.equal(await readFile(f.path, "utf8"), f.bytes, "rebuild preserves the torn tail verbatim");
});

/** Force already-resolved IO so only an explicit macrotask checkpoint can run queued callbacks. */
async function memoryReads(t: TestContext, f: Awaited<ReturnType<typeof saved>>) {
  const bytes = Buffer.from(f.bytes), named = await lstat(f.path), parent = await lstat(f.folder), close = io.close;
  let reads = 0, closes = 0, replaced = false, afterRead: (() => void) | undefined;
  t.mock.method(io, "lstat", async (path: Parameters<typeof io.lstat>[0]) => {
    if (String(path) === f.path) return replaced ? Object.assign(Object.create(Object.getPrototypeOf(named)), named, { ino: named.ino + 1 }) : named;
    if (String(path) === f.folder) return parent;
    assert.fail(`Unexpected stat: ${String(path)}`);
  });
  t.mock.method(io, "stat", async () => named);
  t.mock.method(io, "realpath", async () => f.folder);
  t.mock.method(io, "read", async (_handle: Parameters<typeof io.read>[0], buffer: Buffer, length: number, position: number) => {
    reads++; const bytesRead = bytes.copy(buffer, 0, position, position + length); afterRead?.(); return { bytesRead, buffer };
  });
  t.mock.method(io, "close", async (handle: Parameters<typeof io.close>[0]) => { closes++; await close(handle); });
  let now = 0; t.mock.method(performance, "now", () => now += 9);
  return { counts: () => ({ reads, closes }), afterRead(callback: () => void) { afterRead = callback; }, replace() { replaced = true; } };
}

test("scan yields a macrotask between blocks of a large partial line and abort closes without file fault", async t => {
  const f = await saved(t, [input[0]], '{"unfinished":"' + "x".repeat(200_000));
  const memory = await memoryReads(t, f), controller = new AbortController();
  memory.afterRead(() => { setImmediate(() => controller.abort()); });
  await assert.rejects(readConversation(f.path, conversationId, { services: stage2AuditServices, signal: controller.signal }), cause => {
    assert(cause instanceof DOMException); assert.equal(cause.name, "AbortError"); assert.equal(publicRunner.RunnerError.is(cause), false); return true;
  });
  assert.deepEqual(memory.counts(), { reads: 1, closes: 1 });
  // Cancellation neither rewrites the file nor poisons later independent loads.
  memory.afterRead(() => {});
  assert.equal((await readConversation(f.path, conversationId, { services: stage2AuditServices })).partial, true);
});

test("scan cancels between buffered records before parsing the next one", async t => {
  const f = await saved(t), memory = await memoryReads(t, f), controller = new AbortController(), observe = ConversationState.prototype.observe;
  let observed = 0;
  t.mock.method(ConversationState.prototype, "observe", function(this: ConversationState, value: ConversationRecord, options?: ConversationObservation) {
    observed++; setImmediate(() => controller.abort()); return observe.call(this, value, options);
  });
  await assert.rejects(readConversation(f.path, conversationId, { services: stage2AuditServices, signal: controller.signal }), { name: "AbortError" });
  assert.equal(observed, 1); assert.deepEqual(memory.counts(), { reads: 1, closes: 1 });
});

for (const changed of ["size", "mtime", "ctime"] as const) test(`scan retains its full-file ${changed} consistency barrier after shared reader close`, async t => {
  const f = await saved(t), close = io.close, stat = io.lstat;
  let closed = false;
  t.mock.method(io, "close", async (handle: Parameters<typeof io.close>[0]) => {
    await close(handle); closed = true;
    if (changed === "size") await appendFile(f.path, " ");
    if (changed === "mtime") await utimes(f.path, new Date("2027-01-01T00:00:00Z"), new Date("2027-01-01T00:00:00Z"));
  });
  if (changed === "ctime") t.mock.method(io, "lstat", async (...args: Parameters<typeof io.lstat>) => {
    const value = await stat(...args);
    if (closed && String(args[0]) === f.path) { assert(typeof value.ctimeMs === "number"); value.ctimeMs += 1; }
    return value;
  });
  await assert.rejects(readConversation(f.path, conversationId, { services: stage2AuditServices }), code("IO_FAILED")); assert(closed);
});

test("scan rechecks file identity across a macrotask yield, and pre-aborted load does no IO", async t => {
  const f = await saved(t), memory = await memoryReads(t, f), controller = new AbortController();
  controller.abort(); await assert.rejects(readConversation(f.path, conversationId, { services: stage2AuditServices, signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(memory.counts(), { reads: 0, closes: 0 });
  memory.afterRead(() => { setImmediate(() => memory.replace()); });
  await assert.rejects(readConversation(f.path, conversationId, { services: stage2AuditServices }), code("IO_FAILED"));
  assert.equal(memory.counts().closes, 1);
});

for (const action of ["abort", "replace"] as const) test(`shared iterator yield preserves ${action} before buffered delivery`, async t => {
  const f = await saved(t), memory = await memoryReads(t, f), controller = new AbortController(), state = new ConversationState(conversationId);
  memory.afterRead(() => { setImmediate(() => action === "abort" ? controller.abort() : memory.replace()); });
  const reader = subscribeFileRecords({ signal: controller.signal, maxLineBytes: maxRecordLineBytes,
    locate: async () => ({ path: f.path, validator: {
      observe(value) { assert(checkCapturedConversationRecord(value)); state.observe(value); }, validatePrefix() { state.validateHeader(); }, isTerminal() { return false; },
    } }),
  });
  try {
    if (action === "abort") assert.equal((await reader.next()).done, true);
    else await assert.rejects(reader.next(), code("IO_FAILED"));
    assert.equal(state.sequence, 0, "no buffered row escapes after cancellation/identity change");
    assert.deepEqual(memory.counts(), { reads: 1, closes: 1 });
  } finally { await reader.return!(); }
});

for (const owner of ["Job", "Conversation"] as const) test(`${owner} public reader retains capture safety and isolates delivery from validator/other readers`, async t => {
  const f = await saved(t), observe = ConversationState.prototype.observe;
  let observed: ConversationRecord | undefined;
  t.mock.method(ConversationState.prototype, "observe", function(this: ConversationState, value: ConversationRecord, options?: ConversationObservation) {
    if (value.type === "runner.log") observed = value;
    return observe.call(this, value, options);
  });
  const count = captureCounter(t), controllers = [new AbortController(), new AbortController()];
  const readers: AsyncIterator<RunRecord>[] = [];
  if (owner === "Conversation") {
    const runner = createConversationRunner({ recordDirectory: f.root, instructions: "Synthetic system" });
    const handle = (await runner.getConversation({ conversationId: conversationId }))!;
    for (const controller of controllers) readers.push(handle.subscribeRecords({ signal: controller.signal })[Symbol.asyncIterator]());
  } else {
    const runId = "r1", folder = join(f.root, "jobs", "example"); await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, `${runId}.jsonl`), jsonl([
      { runId, sequence: 1, at, type: "job.start", jobId: "example" },
      { runId, sequence: 2, at, type: "job.log", level: "info", event: "Synthetic fact", payload: probe() },
      { runId, sequence: 3, at, type: "job.end", status: "completed" },
    ]), { mode: 0o600 });
    const runner = publicRunner.createJobRunner({ recordDirectory: f.root, services: {} });
    for (const controller of controllers) readers.push(runner.subscribeRecords({ runId, signal: controller.signal })[Symbol.asyncIterator]());
  }
  const deliveries: RunRecord[] = [];
  try {
    for (const reader of readers) {
      for (;;) {
        const next = await reader.next();
        assert(!next.done, "the requested historical record must be delivered");
        const row = next.value;
        if (row.type === (owner === "Job" ? "job.log" : "runner.log")) { deliveries.push(row); break; }
      }
    }
    // The shared reader captures once per delivery; internal relation checks reuse the captured tree.
    assert.equal(count(), 2);
    const dataOf = (entry: RunRecord) => entry.type === "job.log" && entry.level === "info" ? entry.payload : entry.type === "runner.log" && "conversationId" in entry ? entry.payload : undefined;
    for (const delivery of deliveries) {
      const data = dataOf(delivery); assert.ok(data && typeof data === "object");
      assert.equal(Object.getPrototypeOf(data), Object.prototype);
      assert(Object.is((data as { zero: number }).zero, -0));
      assert.equal(Object.hasOwn(data, "__proto__"), true);
    }
    (dataOf(deliveries[0]) as { zero: number }).zero = 99;
    assert(Object.is((dataOf(deliveries[1]) as { zero: number }).zero, -0));
    if (owner === "Conversation") {
      assert(observed?.type === "runner.log");
      assertProbe(observed.payload);
    }
  } finally { controllers.forEach(controller => controller.abort()); await Promise.all(readers.map(reader => reader.return?.())); }
});
