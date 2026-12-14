import { recordsJsonl } from "../record-view.ts";
/** Identity lookup and result reads have separate admission, scope, and fault boundaries. */
import assert from "node:assert/strict";
import { type ConversationToolContext, isToolResult } from "./fixtures.ts";
import Ajv from "ajv";
import { appendFile, chmod, link, mkdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { conversationTesting } from "../../conversation/runner.ts";
import { io } from "../../store/files.ts";
import type { Conversation } from "../../index.ts";
import { code, isRawConversationPath } from "../fixtures.ts";
import { answer, conversationFixture, createConversationRunner, modelFixture, noArguments, send, snapshot, until } from "./fixtures.ts";

const rawPath = (root: string, conversationId: string) => join(root, "conversations", `${conversationId}.jsonl`);
const summaryPath = (root: string, conversationId: string) => join(root, "results", "conversations", `${conversationId}.jsonl`);
async function finished(t: Parameters<typeof conversationFixture>[0]) {
  const model = modelFixture(t), f = await conversationFixture(t), { runId } = await send(f.runner, { text: "A" });
  await until(f.runner, runId, v => v.status === "idle");
  const conversation = (await f.runner.getConversation({ conversationId: runId }))!;
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  return { ...f, recordDirectory: await realpath(f.recordDirectory), runId, conversation, model, cold: createConversationRunner(f.options) };
}

test("identity lookup rejects invalid counts and identities before IO without getters or coercion", async t => {
  const f = await conversationFixture(t); let callbacks = 0, accesses = 0;
  const getter = Object.defineProperty({}, "conversationId", { enumerable: true, get() { callbacks++; return "r00000001"; } });
  const coercible = { toString() { callbacks++; return "r00000001"; }, valueOf() { callbacks++; return "r00000001"; } };
  const proxy = new Proxy({}, { get() { callbacks++; throw new Error("Unexpected proxy callback"); } });
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  const invalid: unknown[][] = [[], [{ conversationId: "r00000001" }, undefined], [{ conversationId: "r00000001" }, {}],
    ...[undefined, null, 0, true, {}, [], getter, coercible, proxy, revoked.proxy, new String("r00000001"),
      ...["", "../escape", "r/escape", ".", "..", "white space", "r00000001\n", "r\0bad", "\ud800", "a".repeat(129)].map(conversationId => ({ conversationId }))].map(value => [value])];
  const mocks = Object.keys(io).map(key => t.mock.method(io, key as keyof typeof io, () => { accesses++; throw new Error("Invalid identity lookup reached IO"); }));
  try {
    for (const args of invalid) await assert.rejects(Reflect.apply(f.runner.getConversation, f.runner, args), code("INVALID_ARGUMENT"));
    assert.equal(callbacks, 0); assert.equal(accesses, 0);
  } finally { for (const mock of mocks) mock.mock.restore(); }
});

test("unknown handle lookups ignore standalone result files, while the published list validates them", async t => {
  const f = await conversationFixture(t), conversationId = "r00000001";
  assert.equal(await f.runner.getConversation({ conversationId }), null); assert.deepEqual(await f.runner.listConversations(), []);
  await assert.rejects(stat(f.recordDirectory), { code: "ENOENT" });
  await mkdir(join(f.recordDirectory, "results", "conversations"), { recursive: true, mode: 0o700 });
  await writeFile(summaryPath(f.recordDirectory, conversationId), "bad\n", { mode: 0o600 });
  assert.equal(await f.runner.getConversation({ conversationId }), null); await assert.rejects(f.runner.listConversations(), code("INVALID_DATA"));
  await mkdir(join(f.recordDirectory, "conversations"), { mode: 0o700 }); await chmod(summaryPath(f.recordDirectory, conversationId), 0o644);
  t.mock.method(io, "open", () => { throw new Error("Unknown lookup opened a file"); });
  assert.equal(await f.runner.getConversation({ conversationId }), null); await assert.rejects(f.runner.listConversations(), code("IO_FAILED"));
  await assert.rejects(stat(join(f.recordDirectory, "locks")), { code: "ENOENT" });
});

test("Conversation result distinguishes a cold missing file from its parent vanishing during discovery", async t => {
  const f = await conversationFixture(t), handle = await f.runner.createConversation();
  const root = await realpath(f.recordDirectory), folder = join(root, "results", "conversations"), path = summaryPath(root, handle.conversationId);
  const moved = join(root, "summaries-away"), expected = await handle.getSummary(), saved = join(folder, ".saved");
  await rename(path, saved);
  await assert.rejects(handle.getSummary(), code("INVALID_DATA"));
  await rename(saved, path);
  const lstat = io.lstat;
  let observed = false;
  const lookup = t.mock.method(io, "lstat", async (...args: Parameters<typeof io.lstat>) => {
    const stat = await lstat(...args);
    if (String(args[0]) === path) { observed = true; await rename(folder, moved); }
    return stat;
  });
  try {
    await assert.rejects(handle.getSummary(), code("IO_FAILED"));
    assert.equal(observed, true);
  } finally {
    lookup.mock.restore();
    if (observed) await rename(moved, folder);
  }
  assert.deepEqual(await handle.getSummary(), expected);
});

for (const unsafe of ["bad-raw", "bad-summary", "raw-permissions", "summary-permissions", "raw-symlink", "summary-hardlink", "invalid-name"] as const)
  test(`target lookup/result never discovers another Conversation's ${unsafe}`, async t => {
    const f = await finished(t), other = "r99999999", expected = await f.conversation.getSummary();
    const otherRaw = rawPath(f.recordDirectory, other), otherSummary = summaryPath(f.recordDirectory, other);
    const resultFault = unsafe.startsWith("summary-") || unsafe === "bad-summary";
    const info = { type: "conversation.info", conversationId: other, createdAt: expected.createdAt, updatedAt: expected.createdAt };
    await writeFile(otherRaw, "bad\n", { mode: 0o600 });
    await writeFile(otherSummary, resultFault ? "bad\n" : JSON.stringify(info) + "\n", { mode: 0o600 });
    if (unsafe === "raw-permissions") await chmod(otherRaw, 0o644);
    if (unsafe === "summary-permissions") await chmod(otherSummary, 0o644);
    if (unsafe === "raw-symlink") { await rm(otherRaw); await symlink(rawPath(f.recordDirectory, f.runId), otherRaw); }
    if (unsafe === "summary-hardlink") { await rm(otherSummary); const outside = join(f.parent, "outside"); await writeFile(outside, "bad\n", { mode: 0o600 }); await link(outside, otherSummary); }
    if (unsafe === "invalid-name") await writeFile(join(f.recordDirectory, "conversations", "bad name.jsonl"), "bad\n", { mode: 0o600 });
    const open = io.open, lstat = io.lstat, opened: string[] = [];
    t.mock.method(io, "readdir", () => { throw new Error("Target operation enumerated history"); });
    t.mock.method(io, "lstat", (...args: Parameters<typeof io.lstat>) => { assert.notEqual(String(args[0]), otherRaw); assert.notEqual(String(args[0]), otherSummary); return lstat(...args); });
    t.mock.method(io, "open", (...args: Parameters<typeof io.open>) => { opened.push(String(args[0])); return open(...args); });
    for (const runner of [f.cold, f.cold, createConversationRunner(f.options)]) {
      const handle = (await runner.getConversation({ conversationId: f.runId }))!; assert.deepEqual(await handle.getSummary(), expected);
    }
    assert.deepEqual(opened, Array(3).fill(summaryPath(f.recordDirectory, f.runId))); t.mock.restoreAll();
    if (resultFault) await assert.rejects(f.cold.listConversations(), code(unsafe === "bad-summary" ? "INVALID_DATA" : "IO_FAILED"));
    else assert.deepEqual((await f.cold.listConversations()).map(row => row.conversationId).sort(), [f.runId, other].sort());
  });

for (const target of ["raw", "summary", "root", "conversations", "results"] as const) for (const unsafe of ["permissions", "symlink", "directory", "hardlink"] as const) {
  if ((target === "root" || target === "conversations" || target === "results") && (unsafe === "directory" || unsafe === "hardlink")) continue;
  if (target === "root" && unsafe === "symlink") continue;
  test(`identity/result operation enforces ${target} ${unsafe} safety`, async t => {
    const f = await finished(t), file = target === "raw" ? rawPath(f.recordDirectory, f.runId) : target === "summary" ? summaryPath(f.recordDirectory, f.runId)
      : target === "root" ? f.recordDirectory : join(f.recordDirectory, target);
    if (unsafe === "permissions") await chmod(file, target === "raw" || target === "summary" ? 0o644 : 0o755);
    else { const moved = join(f.parent, `outside-${target}`); await rename(file, moved);
      if (unsafe === "symlink") await symlink(moved, file); if (unsafe === "hardlink") await link(moved, file); if (unsafe === "directory") await mkdir(file, { mode: 0o700 }); }
    if (target === "summary" || target === "results") {
      assert.ok(await f.cold.getConversation({ conversationId: f.runId })); await assert.rejects(f.conversation.getSummary(), code("IO_FAILED"));
    } else await assert.rejects(f.cold.getConversation({ conversationId: f.runId }), code("IO_FAILED"));
  });
}

test("permission and arbitrary identity IO failures are not unknown null", async t => {
  const f = await finished(t), lstat = io.lstat;
  for (const failure of ["EACCES", "EIO"]) {
    const mock = t.mock.method(io, "lstat", (...args: Parameters<typeof io.lstat>) => String(args[0]) === rawPath(f.recordDirectory, f.runId)
      ? Promise.reject(Object.assign(new Error("Synthetic"), { code: failure })) : lstat(...args));
    await assert.rejects(f.cold.getConversation({ conversationId: f.runId }), code("IO_FAILED")); mock.mock.restore();
  }
});

for (const missing of ["root", "conversations"] as const) for (const state of ["idle", "pending-approval"] as const)
  test(`missing ${missing} for ${state} separates read scope from execution quarantine`, async t => {
    const model = modelFixture(t), signals: AbortSignal[] = [], f = await conversationFixture(t, { tools: state === "idle" ? [] : [{ name: "save", description: "Write", kind: "write",
      parameters: noArguments, resultSchema: { type: "boolean" }, execute(_args, context) { signals.push(context.abortSignal); return { status: "completed", result: true }; } }] });
    if (state === "pending-approval") model.reply = () => ({ status: "completed", output: [{ type: "tool.request", callId: "first", data: { name: "save", arguments: {} } }, { type: "assistant.message", message: "Separate approval scope" }, { type: "tool.request", callId: "later", data: { name: "save", arguments: {} } }] });
    const { runId } = await send(f.runner, { text: "A" }), handle = (await f.runner.getConversation({ conversationId: runId }))!;
    if (state === "idle") await until(f.runner, runId, v => v.status === "idle");
    else { await until(f.runner, runId, v => v.pendingApprovals?.length === 2); await handle.decide({ callIds: ["first"], decision: "approve" });
      await until(f.runner, runId, v => v.pendingApprovals?.includes("later") === true && v.messages.some(isToolResult)); assert.equal(signals[0].aborted, false); }
    const expected = await handle.getSummary(), source = await readFile(rawPath(f.recordDirectory, runId)), summary = await readFile(summaryPath(f.recordDirectory, runId));
    const directory = missing === "root" ? f.recordDirectory : join(f.recordDirectory, "conversations"), moved = join(f.parent, "moved"), cold = createConversationRunner(f.options);
    await rename(directory, moved);
    try {
      assert.equal(await cold.getConversation({ conversationId: runId }), null);
      if (missing === "root") await assert.rejects(handle.getSummary(), code("INVALID_DATA")); else assert.deepEqual(await handle.getSummary(), expected);
      await assert.rejects(handle.stop(), code("IO_FAILED"));
      if (state === "pending-approval") assert.equal(signals[0].aborted, true);
    } finally { await rename(moved, directory); }
    await assert.rejects(handle.sendMessage({ text: "cannot revive" }), code("IO_FAILED"));
    assert.deepEqual(await readFile(rawPath(f.recordDirectory, runId)), source); assert.deepEqual(await readFile(summaryPath(f.recordDirectory, runId)), summary);
  });

test("global owner loss cancels every parked Conversation capability once without writing or resuming accepted queues", async t => {
  const model = modelFixture(t), contexts: ConversationToolContext[] = [];
  const f = await conversationFixture(t, { tools: [{ name: "save", description: "Write", kind: "write", parameters: noArguments,
    resultSchema: { type: "boolean" }, execute(_args, context) { contexts.push(context); return { status: "completed", result: true }; } }] });
  model.reply = () => ({ status: "completed", output: [
    { type: "tool.request", callId: "first", data: { name: "save", arguments: {} } }, { type: "assistant.message", message: "Separate approval scope" },
    { type: "tool.request", callId: "later", data: { name: "save", arguments: {} } },
  ] });
  const handles: Conversation[] = [];
  for (const text of ["Conversation A", "Conversation B"]) {
    const { runId } = await send(f.runner, { text }), handle = (await f.runner.getConversation({ conversationId: runId }))!;
    await until(f.runner, runId, view => view.pendingApprovals?.length === 2);
    await handle.decide({ callIds: ["first"], decision: "approve" });
    await until(f.runner, runId, view => view.pendingApprovals?.includes("later") === true && view.messages.some(isToolResult));
    await handle.sendMessage({ text: `Accepted queue for ${text}` }); handles.push(handle);
  }
  const root = await realpath(f.recordDirectory); await conversationTesting.drain(root);
  assert.equal(contexts.length, 2); assert.ok(contexts.every(context => !context.abortSignal.aborted));
  const saved = await Promise.all(handles.map(async handle => ({
    source: await readFile(rawPath(root, handle.conversationId)), summary: await readFile(summaryPath(root, handle.conversationId)),
  })));
  const aborts = [0, 0], reentrant: Promise<unknown>[] = [];
  for (const [index, context] of contexts.entries()) context.abortSignal.addEventListener("abort", () => {
    aborts[index]++;
    // Abort listeners may re-enter the owner boundary. The fault must already be
    // latched and notification must not await a queue or recurse into another abort.
    reentrant.push(handles[index].stop().then(() => assert.fail("Reentrant stop unexpectedly accepted"), cause => cause));
  });
  const write = io.write; let writes = 0;
  t.mock.method(io, "write", (...args: Parameters<typeof io.write>) => { writes++; return write(...args); });
  const moved = join(f.parent, "moved-global-owner"); await rename(root, moved);
  try {
    await assert.rejects(handles[0].stop(), code("IO_FAILED"));
    assert.ok(contexts.every(context => context.abortSignal.aborted), "losing the global owner cancels other Conversations too");
    assert.deepEqual(aborts, [1, 1]);
    assert.equal(reentrant.length, 2); for (const fault of await Promise.all(reentrant)) assert.ok(code("IO_FAILED")(fault));
  } finally { await rename(moved, root); }
  for (const handle of handles) {
    await assert.rejects(handle.stop(), code("IO_FAILED"));
    await assert.rejects(handle.sendMessage({ text: "Cannot accept under a lost owner" }), code("IO_FAILED"));
    await assert.rejects(handle.decide({ callIds: ["later"], decision: "approve" }), code("IO_FAILED"));
  }
  await conversationTesting.drain(root);
  assert.deepEqual(aborts, [1, 1]); assert.equal(contexts.length, 2, "completed writes remain the only effects");
  assert.equal(model.calls.length, 2, "neither the pending approvals nor already-ACKed queues resume");
  assert.equal(writes, 0, "owner failure notification does not attempt source or summary writes");
  for (const [index, handle] of handles.entries()) {
    assert.deepEqual(await readFile(rawPath(root, handle.conversationId)), saved[index].source);
    assert.deepEqual(await readFile(summaryPath(root, handle.conversationId)), saved[index].summary);
  }
});

test("configured root aliases remain read-only and missing aliases do not create replacement roots", async t => {
  modelFixture(t); const f = await conversationFixture(t), canonical = join(f.parent, "canonical");
  await mkdir(canonical, { mode: 0o700 }); await symlink(canonical, f.recordDirectory);
  const { runId } = await send(f.runner, { text: "A" }); await until(f.runner, runId, v => v.status === "idle");
  const handle = (await f.runner.getConversation({ conversationId: runId }))!, expected = await handle.getSummary(), moved = join(f.parent, "moved-alias");
  await rename(f.recordDirectory, moved);
  try { assert.equal(await f.runner.getConversation({ conversationId: runId }), null); await assert.rejects(handle.getSummary(), code("INVALID_DATA")); await assert.rejects(stat(f.recordDirectory), { code: "ENOENT" }); }
  finally { await rename(moved, f.recordDirectory); }
  assert.deepEqual(await handle.getSummary(), expected);
});

test("running/stopping/parked result reads use only published results with zero historical schema compilation", async t => {
  const model = modelFixture(t), f = await conversationFixture(t, { tools: [{ name: "save", description: "Write", kind: "write", parameters: noArguments, resultSchema: {}, execute: () => ({ status: "completed", result: null }) }] });
  const { runId } = await send(f.runner, { text: "A" }); await until(f.runner, runId, v => v.status === "idle");
  const handle = (await f.runner.getConversation({ conversationId: runId }))!, expected = await handle.getSummary(), gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  t.after(() => gate.resolve()); model.reply = async () => { entered.resolve(); await gate.promise; return answer(); };
  await handle.sendMessage({ text: "B" }); await entered.promise;
  const cold = (await createConversationRunner(f.options).getConversation({ conversationId: runId }))!, open = io.open;
  const readMock = t.mock.method(io, "open", (...args: Parameters<typeof io.open>) => { assert.ok(!isRawConversationPath(args[0])); return open(...args); });
  const compileMock = t.mock.method(Ajv.prototype, "compile", () => { throw new Error("Historical schema compilation during query"); });
  assert.deepEqual(await handle.getSummary(), expected); assert.deepEqual(await cold.getSummary(), expected); assert.deepEqual(await f.runner.listConversations(), [expected]);
  readMock.mock.restore(); compileMock.mock.restore(); await handle.stop();
  assert.equal((await snapshot(f.runner, runId)).status, "stopping"); assert.deepEqual(await handle.getSummary(), expected);
  gate.resolve(); await until(f.runner, runId, v => v.status === "idle");
  model.reply = () => ({ status: "completed", output: [{ type: "tool.request", callId: "parked", data: { name: "save", arguments: {} } }] });
  await handle.sendMessage({ text: "C" }); await until(f.runner, runId, v => !!v.pendingApprovals?.length);
  const settled = await handle.getSummary(); assert.equal(settled.runCount, 2);
  const parkedCompile = t.mock.method(Ajv.prototype, "compile", () => { throw new Error("Parked history compilation"); });
  assert.deepEqual(await cold.getSummary(), settled); parkedCompile.mock.restore();
  const path = summaryPath(f.recordDirectory, runId), rows = (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  rows[0].createdAt = rows[0].updatedAt = "2000-01-01T00:00:00.000Z"; rows.at(-1).endedAt = "1999-01-01T00:00:00.000Z";
  await writeFile(path, recordsJsonl(rows));
  const changed = await handle.getSummary(); assert.equal(changed.createdAt, rows[0].createdAt); assert.equal(changed.updatedAt, rows.at(-1).endedAt);
  await appendFile(path, "bad\n"); await assert.rejects(handle.getSummary(), code("INVALID_DATA")); await assert.rejects(f.runner.listConversations(), code("INVALID_DATA"));
});
