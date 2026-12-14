import { recordsJsonl } from "../record-view.ts";
import type { ConversationRecordOf as RecordOf } from "../record-view.ts";
/** Target-first ACKs and bounded, cancellable, per-file recovery; all services and histories are synthetic. */
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { chmod, mkdir, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import test from "node:test";
import { checkConversationRecord, type ConversationRecord } from "../../index.ts";
import type { TestRecord } from "../record-view.ts";
import type { ConversationPayload } from "../../conversation/state.ts";
import { ConversationFile } from "../../conversation/files.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { io } from "../../store/files.ts";
import { code } from "../fixtures.ts";
import { answer, conversationFixture, conversationRows, createConversationRunner, modelFixture, until } from "./fixtures.ts";

const users = ({ native }: ReturnType<typeof modelFixture>["calls"][number]) =>
  native.input.flatMap(item => "role" in item && item.role === "user" ? [item.content] : []);
const lastUser = (call: ReturnType<typeof modelFixture>["calls"][number]) => {
  const value = users(call).at(-1);
  assert.equal(typeof value, "string");
  return value;
};

function failureCode(row: TestRecord | undefined) {
  assert(row?.type === "turn.end" && row.status === "failed");
  return row.errorCode;
}
const at = "2026-01-01T00:00:00.000Z";
const pathOf = (root: string, conversationId: string) => join(root, "conversations", `${conversationId}.jsonl`);
const jsonl = (rows: readonly ConversationRecord[]) => recordsJsonl(rows);
function history(conversationId: string, active?: string, pending: string[] = []): ConversationRecord[] {
  const rows: ConversationRecord[] = [];
  const push = (payload: ConversationPayload) => {
    const row: unknown = { conversationId: conversationId, sequence: rows.length + 1, at, ...payload };
    assert(checkConversationRecord(row)); rows.push(row);
  };
  push({ type: "conversation.info" });
  if (active) {
    push({ type: "turn.user", message: active });
    push({ type: "turn.start", turnSequence: 2, instructions: "Synthetic system" });
  }
  for (const message of pending) push({ type: "turn.user", message });
  return rows;
}
async function seed(root: string, conversationId: string, active?: string, pending: string[] = [], torn = false): Promise<ConversationRecord[]> {
  await mkdir(join(root, "conversations"), { recursive: true, mode: 0o700 });
  const rows = history(conversationId, active, pending);
  await writeFile(pathOf(root, conversationId), jsonl(rows) + (torn ? '{"torn":' : ""), { mode: 0o600 }); return rows;
}
function readonlyOpen(args: Parameters<typeof io.open>, path: string): boolean {
  return String(args[0]) === path && typeof args[1] === "number" && !(args[1] & (constants.O_WRONLY | constants.O_RDWR));
}

test("a new cached target ACK opens no old body; sweep schedules B before finishing blocked C", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), b = "r00000001", c = "r00000002";
  const prefix = await seed(f.recordDirectory, b, "Old B", ["Queued B"]); await seed(f.recordDirectory, c, "Old C", ["Queued C"]);
  await f.runner.rebuildConversationResults(); const root = await realpath(f.recordDirectory);
  const open = io.open, entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const opened: string[] = [];
  const injection = t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    for (const conversationId of [b, c]) if (readonlyOpen(args, pathOf(root, conversationId))) {
      opened.push(conversationId); if (conversationId === c) { entered.resolve(); await release.promise; }
    }
    return open(...args);
  });
  try {
    const target = await f.runner.createConversation();
    await f.runner.getConversation({ conversationId: b }); await f.runner.listConversations(); await target.getSummary();
    assert.deepEqual(opened, [], "identity creation/lookups and saved summaries do not read bodies");
    await target.sendMessage({ text: "New target" });
    assert.deepEqual(opened, [], "ACK is ahead of background body IO, not just ahead of sweep completion");
    await entered.promise;
    await until(f.runner, b, view => view.status === "idle" && !view.pendingInputs.length);
    assert.ok(model.calls.some(call => lastUser(call) === "Queued B"));
    assert(!model.calls.some(call => users(call).includes("Old B")));
    const recovered = await conversationRows(root, b); assert.deepEqual(recovered.slice(0, prefix.length), prefix);
    assert.deepEqual(recovered.flatMap(row => row.type === "turn.end" && row.status === "failed" && row.errorCode === "INTERRUPTED" ? [row.turnSequence] : []), [2]);
    release.resolve(); await conversationTesting.drain(root);
    await until(f.runner, c, view => view.status === "idle" && !view.pendingInputs.length);
    await until(f.runner, target.conversationId, view => view.status === "idle");
    const queued = model.calls.map(lastUser).sort();
    assert.deepEqual(queued, ["New target", "Queued B", "Queued C"]);
  } finally { release.resolve(); injection.mock.restore(); }
});

test("an unrelated invalid body cannot roll back an ACK or stop the sweep from scheduling B/C", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), bad = "r00000000", b = "r00000001", c = "r00000002";
  await seed(f.recordDirectory, bad); await seed(f.recordDirectory, b, "Old B", ["Queued B"]); await seed(f.recordDirectory, c, undefined, ["Queued C"]);
  await f.runner.rebuildConversationResults(); const root = await realpath(f.recordDirectory), warnings: string[] = [];
  const raw = jsonl(history(bad)) + JSON.stringify({ conversationId: bad, at, sequence: 2, type: "turn.end", turnSequence: 987, status: "completed" }) + "\n";
  await writeFile(pathOf(root, bad), raw);
  t.mock.method(process, "emitWarning", (warning: string | Error, options: { code?: string; type?: string }) => {
    assert.equal(options.code, "RUNNER_CONVERSATION_RECOVERY"); assert.equal(options.type, "RunnerWarning"); warnings.push(String(warning));
  });
  const target = await f.runner.createConversation(); await target.sendMessage({ text: "Durably accepted" });
  await conversationTesting.drain(root);
  for (const conversationId of [target.conversationId, b, c]) await until(f.runner, conversationId, view => view.status === "idle" && !view.pendingInputs.length);
  assert.equal(warnings.length, 1); assert.equal(JSON.parse(warnings[0]).conversationId, bad);
  assert.ok(JSON.parse(warnings[0]).diagnostic); assert.equal(warnings[0].includes("Private body"), false);
  assert.equal(await readFile(pathOf(root, bad), "utf8"), raw);
  assert.deepEqual(model.calls.map(lastUser).sort(), ["Durably accepted", "Queued B", "Queued C"]);
});

for (const fault of ["permissions", "symlink", "stat"] as const) test(`single-file metadata fault (${fault}) is isolated from sibling recovery and pending scheduling`, async t => {
  const model = modelFixture(t), f = await conversationFixture(t), bad = "r00000000", b = "r00000001";
  await seed(f.recordDirectory, bad, "Unsafe old input", ["Unsafe queued input"]);
  const prefix = await seed(f.recordDirectory, b, "Old B", ["Queued B"]);
  await f.runner.rebuildConversationResults();
  // Identity allocation stays strict: establish the healthy target before making
  // an unrelated historical file unsafe, then exercise its existing handle.
  const target = await f.runner.createConversation(), root = await realpath(f.recordDirectory), badPath = pathOf(root, bad);
  const original = await readFile(badPath), outside = join(await realpath(f.parent), "outside.jsonl");
  if (fault === "permissions") await chmod(badPath, 0o644);
  if (fault === "symlink") { await rename(badPath, outside); await symlink(outside, badPath); }
  const lstat = io.lstat;
  if (fault === "stat") t.mock.method(io, "lstat", (...args: Parameters<typeof io.lstat>) => {
    if (String(args[0]) === badPath) throw Object.assign(new Error("Synthetic single-file stat failure"), { code: "EIO" });
    return lstat(...args);
  });
  const warnings: string[] = [], open = io.open; let unsafeOpens = 0;
  t.mock.method(process, "emitWarning", (warning: string | Error, options: { code?: string }) => {
    assert.equal(options.code, "RUNNER_CONVERSATION_RECOVERY"); warnings.push(String(warning));
  });
  t.mock.method(io, "open", (...args: Parameters<typeof io.open>) => {
    if ([badPath, outside].includes(String(args[0]))) unsafeOpens++; return open(...args);
  });
  await target.stop(); await conversationTesting.drain(root);
  assert.equal(warnings.length, 1); assert.equal(JSON.parse(warnings[0]).conversationId, bad);
  assert.ok(JSON.parse(warnings[0]).diagnostic); assert.equal(unsafeOpens, 0, "unsafe metadata is rejected before opening the body");
  const recovered = await conversationRows(root, b); assert.deepEqual(recovered.slice(0, prefix.length), prefix);
  assert.equal(recovered.length, prefix.length + 1); assert.equal(failureCode(recovered.at(-1)), "INTERRUPTED");
  assert.equal(recovered.filter((row): row is RecordOf<"turn.start"> => row.type === "turn.start").length, 1);
  assert.equal(model.calls.length, 0, "cold stop recovers the sibling but keeps its pending input waiting");
  assert.deepEqual((await f.runner.listConversations()).map(row => row.conversationId).sort(), [bad, b, target.conversationId].sort());
  await assert.rejects(f.runner.createConversation(), code("IO_FAILED"));
  await assert.rejects(f.runner.getConversation({ conversationId: bad }), code("IO_FAILED"));
  await target.sendMessage({ text: "Healthy target still accepts" });
  for (const conversationId of [target.conversationId, b]) await until(f.runner, conversationId, view => view.status === "idle" && !view.pendingInputs.length);
  assert.deepEqual(model.calls.map(lastUser).sort(), ["Healthy target still accepts", "Queued B"]);
  const complete = await conversationRows(root, b), received = complete.filter((row): row is RecordOf<"turn.user"> => row.type === "turn.user"), claimed = complete.filter((row): row is RecordOf<"turn.start"> => row.type === "turn.start");
  assert.deepEqual(claimed.map(row => row.turnSequence), received.map(row => row.sequence));
  assert.equal(warnings.length, 1, "a later healthy text does not restart the failed file in a loop");
  await conversationTesting.releaseOwner(root);
  await assert.rejects(f.runner.rebuildConversationResults(), code("IO_FAILED"));
  assert.equal(unsafeOpens, 0, "strict catalog consumers also reject unsafe metadata without opening it");
  assert.deepEqual(await readFile(badPath), original, "neither the unsafe source nor a symlink target is rewritten");
});

test("cold stop recovers only its target before ACK and eventually recovers unvisited queues without enabling them", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), a = "r00000001", b = "r00000002", c = "r00000003";
  for (const conversationId of [a, b, c]) await seed(f.recordDirectory, conversationId, `Old ${conversationId}`, [`Queued ${conversationId}`], true);
  await f.runner.rebuildConversationResults(); const root = await realpath(f.recordDirectory), opened: string[] = [], open = io.open;
  const target = (await f.runner.getConversation({ conversationId: a }))!;
  const injection = t.mock.method(io, "open", (...args: Parameters<typeof io.open>) => {
    for (const conversationId of [a, b, c]) if (readonlyOpen(args, pathOf(root, conversationId))) opened.push(conversationId);
    return open(...args);
  });
  await target.stop(); assert.deepEqual(opened, [a]);
  await conversationTesting.drain(root); injection.mock.restore();
  assert.deepEqual(opened, [a, b, c]); assert.equal(model.calls.length, 0);
  for (const conversationId of [a, b, c]) {
    const rows = await conversationRows(root, conversationId);
    assert.equal(failureCode(rows.at(-1)), "INTERRUPTED"); assert.equal(rows.filter((row): row is RecordOf<"turn.start"> => row.type === "turn.start").length, 1);
    assert.equal((await (await f.runner.getConversation({ conversationId: conversationId }))!.getSummary()).runCount, 1);
  }
  await target.sendMessage({ text: "Enable scheduler" });
  for (const conversationId of [a, b, c]) await until(f.runner, conversationId, view => view.status === "idle" && !view.pendingInputs.length);
  assert.deepEqual(model.calls.map(lastUser).sort(),
    ["Enable scheduler", ...[a, b, c].map(conversationId => `Queued ${conversationId}`)].sort());
});

for (const first of ["target", "sweep"] as const) test(`concurrent ${first}-first load/recovery shares one recorder and never interrupts live execution`, async t => {
  const model = modelFixture(t), f = await conversationFixture(t), a = "r00000001", b = "r00000002";
  await seed(f.recordDirectory, a); await seed(f.recordDirectory, b, "Old B", ["Queued B"], true);
  await f.runner.rebuildConversationResults(); const root = await realpath(f.recordDirectory);
  const [ha, hb] = await Promise.all([a, b].map(async conversationId => (await f.runner.getConversation({ conversationId }))!));
  const repair = ConversationFile.prototype.repairTail, entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const recorders = new Set<ConversationFile>(); let recoveries = 0;
  const injection = t.mock.method(ConversationFile.prototype, "repairTail", async function (this: ConversationFile) {
    if (this.state.conversationId === b) { recorders.add(this); recoveries++; entered.resolve(); await release.promise; }
    return repair.call(this);
  });
  let initial: Promise<void> | undefined;
  try {
    if (first === "target") { initial = hb.stop(); void initial.catch(() => {}); await entered.promise; await ha.stop(); }
    else { await ha.stop(); await entered.promise; }
    const commands = [hb.stop(), hb.sendMessage({ text: "New B1" }), hb.sendMessage({ text: "New B2" })];
    release.resolve(); await Promise.all([initial, ...commands]); await conversationTesting.drain(root);
    assert.equal(recorders.size, 1); assert.equal(recoveries, 1);
    await until(f.runner, b, view => view.status === "idle" && !view.pendingInputs.length);
    const active = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    model.reply = async () => { active.resolve(); await finish.promise; return answer(); };
    try {
      await hb.sendMessage({ text: "Live B" }); await active.promise;
      await hb.sendMessage({ text: "After live B" }); await conversationTesting.drain(root);
      const rows = await conversationRows(root, b);
      assert.deepEqual(rows.flatMap(row => row.type === "turn.end" && row.status === "failed" && row.errorCode === "INTERRUPTED" ? [row.turnSequence] : []), [2], "only the crashed input is interrupted");
      assert.equal(rows.filter((row): row is RecordOf<"turn.start"> => row.type === "turn.start").length, 5, "queued live text is not claimed early");
      finish.resolve(); await until(f.runner, b, view => view.status === "idle" && !view.pendingInputs.length);
      const complete = await conversationRows(root, b), received = complete.filter((row): row is RecordOf<"turn.user"> => row.type === "turn.user"), claimed = complete.filter((row): row is RecordOf<"turn.start"> => row.type === "turn.start");
      // Concurrent B1/B2 requests have no invocation-order guarantee. FIFO is the
      // durable turn.user sequence, not the order Promise.all was constructed.
      assert.deepEqual(received.map(row => row.message).sort(), ["Old B", "Queued B", "New B1", "New B2", "Live B", "After live B"].sort());
      assert.deepEqual(received.slice(0, 2).map(row => row.message), ["Old B", "Queued B"]);
      assert.deepEqual(received.slice(-2).map(row => row.message), ["Live B", "After live B"]);
      assert.deepEqual(claimed.map(row => row.turnSequence), received.map(row => row.sequence));
    } finally { finish.resolve(); }
  } finally { release.resolve(); injection.mock.restore(); }
});

test("a cached pending recovery retries a pre-repair failure without premature check/quarantine", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), conversationId = "r00000001";
  const rows = await seed(f.recordDirectory, conversationId, "Interrupted", ["Queued"], true);
  await f.runner.rebuildConversationResults(); const root = await realpath(f.recordDirectory), handle = (await f.runner.getConversation({ conversationId: conversationId }))!;
  const repair = ConversationFile.prototype.repairTail, recorders = new Set<ConversationFile>(); let attempts = 0;
  const injection = t.mock.method(ConversationFile.prototype, "repairTail", async function (this: ConversationFile) {
    if (this.state.conversationId === conversationId) {
      recorders.add(this); if (++attempts === 1) throw new Error("Synthetic pre-repair failure, no bytes touched");
    }
    return repair.call(this);
  });
  await assert.rejects(handle.sendMessage({ text: "Must not ACK" }), code("IO_FAILED"));
  await Promise.all([handle.stop(), handle.stop()]); await conversationTesting.drain(root); injection.mock.restore();
  assert.equal(recorders.size, 1); assert.equal(attempts, 2); assert.equal(model.calls.length, 0);
  const recovered = await conversationRows(root, conversationId); assert.deepEqual(recovered.slice(0, rows.length), rows);
  assert.equal(recovered.length, rows.length + 1); assert.equal(failureCode(recovered.at(-1)), "INTERRUPTED");
  await handle.sendMessage({ text: "Accepted retry" });
  await until(f.runner, conversationId, view => view.status === "idle" && !view.pendingInputs.length);
  assert.deepEqual(model.calls.map(lastUser), ["Queued", "Accepted retry"]);
});

test("failed body load rejects only that target and retries without caching an incomplete recorder", async t => {
  modelFixture(t); const f = await conversationFixture(t), conversationId = "r00000001";
  await seed(f.recordDirectory, conversationId, "Interrupted"); await f.runner.rebuildConversationResults();
  const root = await realpath(f.recordDirectory), handle = (await f.runner.getConversation({ conversationId: conversationId }))!, open = io.open;
  let attempts = 0;
  const injection = t.mock.method(io, "open", (...args: Parameters<typeof io.open>) => {
    if (readonlyOpen(args, pathOf(root, conversationId)) && ++attempts === 1) throw new Error("Synthetic transient read failure");
    return open(...args);
  });
  await assert.rejects(handle.stop(), code("IO_FAILED")); await handle.stop(); await conversationTesting.drain(root);
  assert.equal(attempts, 2); injection.mock.restore();
  assert.equal((await conversationRows(root, conversationId)).filter((row): row is Extract<RecordOf<"turn.end">,{status:"failed"}> => (row.type === "turn.end" && row.status === "failed")).length, 1);
});

for (const failure of ["enumeration", "owner"] as const) test(`${failure} failure stops the one-shot sweep safely without retry loops`, async t => {
  modelFixture(t); const f = await conversationFixture(t), conversationId = "r00000001";
  const rows = await seed(f.recordDirectory, conversationId, "Interrupted", ["Queued"]); await f.runner.rebuildConversationResults();
  const target = await f.runner.createConversation(), root = await realpath(f.recordDirectory), warnings: string[] = [];
  t.mock.method(process, "emitWarning", (warning: string | Error) => { warnings.push(String(warning)); });
  await target.stop();
  const readdir = io.readdir, lstat = io.lstat; let enumerations = 0;
  t.mock.method(io, "readdir", (...args: Parameters<typeof io.readdir>) => {
    if (String(args[0]) === join(root, "conversations")) {
      enumerations++; if (failure === "enumeration") throw new Error("Synthetic enumeration failure");
    }
    return readdir(...args);
  });
  const ownerFailure = t.mock.method(io, "lstat", (...args: Parameters<typeof io.lstat>) => {
    if (failure === "owner" && String(args[0]) === join(root, "locks", "conversations.lock")) throw new Error("Synthetic global owner failure");
    return lstat(...args);
  });
  await conversationTesting.drain(root);
  assert.equal(warnings.length, 1); assert.equal(JSON.parse(warnings[0]).conversationId, undefined);
  assert.equal(enumerations, failure === "enumeration" ? 1 : 0);
  assert.equal(await readFile(pathOf(root, conversationId), "utf8"), jsonl(rows));
  if (failure === "owner") {
    await assert.rejects(target.stop(), code("IO_FAILED")); ownerFailure.mock.restore();
    await assert.rejects(target.sendMessage({ text: "Cannot ACK under suspect ownership" }), code("IO_FAILED"));
    assert.equal((await conversationRows(root, target.conversationId)).length, 1);
  } else await target.stop();
  await yieldTurn(); await conversationTesting.drain(root); assert.equal(warnings.length, 1, "later commands do not busy-loop a failed sweep");
  ownerFailure.mock.restore();
});

test("releaseOwner cancels and drains an in-flight sweep read without late writes or warnings", async t => {
  modelFixture(t); const f = await conversationFixture(t), b = "r00000001", c = "r00000002";
  await seed(f.recordDirectory, b, "Interrupted B", ["Queued B"], true); await seed(f.recordDirectory, c, "Interrupted C");
  await f.runner.rebuildConversationResults(); const target = await f.runner.createConversation(), root = await realpath(f.recordDirectory);
  const before = await Promise.all([b, c].map(conversationId => readFile(pathOf(root, conversationId))));
  const open = io.open, entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), opened: string[] = [], warnings: string[] = [];
  t.mock.method(process, "emitWarning", (warning: string | Error) => { warnings.push(String(warning)); });
  const injection = t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    for (const conversationId of [b, c]) if (readonlyOpen(args, pathOf(root, conversationId))) {
      opened.push(conversationId); if (conversationId === b) { entered.resolve(); await release.promise; }
    }
    return open(...args);
  });
  try {
    await target.stop(); await entered.promise;
    const closing = conversationTesting.releaseOwner(root); release.resolve(); await closing;
    assert.deepEqual(opened, [b]); assert.deepEqual(warnings, []);
    assert.deepEqual(await Promise.all([b, c].map(conversationId => readFile(pathOf(root, conversationId)))), before);
    injection.mock.restore();
    const next = createConversationRunner(f.options), handle = (await next.getConversation({ conversationId: target.conversationId }))!;
    await handle.stop(); await conversationTesting.releaseOwner(root); await yieldTurn();
    assert.deepEqual(warnings, [], "the previous owner's late callbacks stay silent");
    assert.deepEqual(await Promise.all([b, c].map(conversationId => readFile(pathOf(root, conversationId)))), before);
  } finally { release.resolve(); injection.mock.restore(); }
});

test("creation publication reserves its recorder against concurrent target preparation and sweep discovery", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), first = await f.runner.createConversation(), root = await realpath(f.recordDirectory);
  const create = ConversationFile.create, open = io.open, entered = Promise.withResolvers<ConversationFile>(), release = Promise.withResolvers<void>();
  let bodyReads = 0;
  const creating = t.mock.method(ConversationFile, "create", async (...args: Parameters<typeof ConversationFile.create>) => {
    const file = await create(...args); entered.resolve(file); await release.promise; return file;
  });
  const pending = f.runner.createConversation(); void pending.catch(() => {});
  try {
    const recorder = await entered.promise, conversationId = recorder.state.conversationId;
    const reading = t.mock.method(io, "open", (...args: Parameters<typeof io.open>) => {
      if (readonlyOpen(args, pathOf(root, conversationId))) bodyReads++; return open(...args);
    });
    const discovered = Promise.withResolvers<void>(), readdir = io.readdir;
    const enumerating = t.mock.method(io, "readdir", async (...args: Parameters<typeof io.readdir>) => {
      const result = await readdir(...args);
      if (String(args[0]) === join(root, "conversations")) discovered.resolve(); return result;
    });
    await first.stop(); await discovered.promise;
    const handle = (await f.runner.getConversation({ conversationId: conversationId }))!, accepted = handle.sendMessage({ text: "Newly published" });
    release.resolve(); await pending; await accepted; await conversationTesting.drain(root);
    reading.mock.restore(); enumerating.mock.restore();
    assert.equal(bodyReads, 0, "the initial recorder is shared even while create's Promise is unresolved");
    await until(f.runner, conversationId, view => view.status === "idle"); assert.equal(model.calls.length, 1);
    assert.equal((await conversationRows(root, conversationId)).some(row => (row.type === "turn.end" && row.status === "failed")), false);
  } finally { release.resolve(); creating.mock.restore(); }
});

test("one global owner remains exclusive while its target and sweep prepare independent files", async t => {
  modelFixture(t); const f = await conversationFixture(t), conversationId = "r00000001";
  await seed(f.recordDirectory, conversationId, "Interrupted"); await f.runner.rebuildConversationResults();
  const target = await f.runner.createConversation(), other = createConversationRunner(f.options);
  const competing = (await other.getConversation({ conversationId: conversationId }))!;
  await Promise.all([target.stop(), assert.rejects(competing.stop(), code("RUN_BUSY")), assert.rejects(competing.sendMessage({ text: "Not accepted" }), code("RUN_BUSY"))]);
  const root = await realpath(f.recordDirectory); await conversationTesting.drain(root); await conversationTesting.releaseOwner(root);
  await competing.stop(); await conversationTesting.drain(root);
  assert.equal((await conversationRows(root, conversationId)).filter((row): row is Extract<RecordOf<"turn.end">,{status:"failed"}> => (row.type === "turn.end" && row.status === "failed")).length, 1);
});
