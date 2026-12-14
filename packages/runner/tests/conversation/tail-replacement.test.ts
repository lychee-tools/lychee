import { requireRecord, jsonObject } from "../record-view.ts";
import type { ConversationRecordOf as RecordOf } from "../record-view.ts";
/** Recovery replaces only the torn inode; exact completed bytes survive fsync, publication, and faults. */
import assert from "node:assert/strict";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { conversationTesting } from "../../conversation/runner.ts";
import { io } from "../../store/files.ts";
import { stringifyJson } from "../../json.ts";
import { code } from "../fixtures.ts";
import { createConversationRunner, conversationFixture, conversationRows, modelFixture } from "./fixtures.ts";

for (const fault of ["none", "temp-sync", "rename", "directory-sync"] as const) test(`tail replacement preserves original prefix through ${fault}`, async t => {
  const model = modelFixture(t), f = await conversationFixture(t), created = await f.runner.createConversation(), conversationId = created.conversationId;
  const info = (await conversationRows(f.recordDirectory, conversationId))[0], at = info.at;
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const rows = [info,
    { conversationId, sequence: 2, at, type: "turn.user", message: "Input" },
    { conversationId, sequence: 3, at, type: "turn.start", turnSequence: 2, instructions: "System" },
    { conversationId, sequence: 4, at, type: "runner.log", level: "info", event: "fact", payload: { amount: -0 } },
  ];
  const prefix = Buffer.from(rows.map(row => "  " + stringifyJson(row) + " \n").join("")), original = Buffer.concat([prefix, Buffer.from('{"unfinished":"unfinished')]);
  const directory = join(await realpath(f.recordDirectory), "conversations"), path = join(directory, `${conversationId}.jsonl`);
  await writeFile(path, original); const identity = await lstat(path);
  const names = new Map<number, string>(), trace: string[] = [], open = io.open, close = io.close, sync = io.sync, rename = io.rename;
  t.mock.method(io, "truncate", () => { assert.fail("Published raw inodes must never be truncated"); });
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => { const handle = await open(...args); names.set(handle.fd, String(args[0])); return handle; });
  t.mock.method(io, "close", async (handle: Parameters<typeof io.close>[0]) => { names.delete(handle.fd); await close(handle); });
  t.mock.method(io, "sync", async (handle: Parameters<typeof io.sync>[0]) => {
    const name = names.get(handle.fd) ?? "";
    if (name.startsWith(join(directory, `.${conversationId}.`))) { trace.push("temp-sync"); if (fault === "temp-sync") throw new Error("Synthetic temp fsync failure"); }
    if (name === directory) { trace.push("directory-sync"); if (fault === "directory-sync") throw new Error("Synthetic directory fsync failure"); }
    await sync(handle);
  });
  t.mock.method(io, "rename", async (...args: Parameters<typeof io.rename>) => {
    if (String(args[1]) === path) { trace.push("rename"); if (fault === "rename") throw new Error("Synthetic rename failure"); }
    await rename(...args);
  });
  const runner = createConversationRunner(f.options), handle = (await runner.getConversation({ conversationId }))!;
  if (fault === "none") {
    await handle.stop(); const bytes = await readFile(path);
    assert.deepEqual(bytes.subarray(0, prefix.length), prefix); assert.notEqual((await lstat(path)).ino, identity.ino);
    assert.ok(trace.indexOf("temp-sync") < trace.indexOf("rename")); assert.ok(trace.indexOf("directory-sync") > trace.indexOf("rename"));
    const restored = await conversationRows(f.recordDirectory, conversationId);
    assert.ok(Object.is(jsonObject(requireRecord(restored.find((row): row is RecordOf<"runner.log"> => row.type === "runner.log"), "runner.log").payload).amount, -0));
    assert.equal(restored[0].type, "conversation.info");
    const terminal = requireRecord(restored.at(-1), "turn.end");
    assert.equal(terminal.status, "failed"); assert.equal(terminal.errorCode, "INTERRUPTED");
  } else {
    await assert.rejects(handle.stop(), code("IO_FAILED")); const bytes = await readFile(path);
    assert.deepEqual(bytes.subarray(0, prefix.length), prefix);
    assert.deepEqual(bytes, fault === "directory-sync" ? prefix : original);
    await assert.rejects(handle.sendMessage({ text: "Do not revive this recorder" }), code("IO_FAILED"));
  }
  assert.equal(model.calls.length, 0);
});
