/** Name-only Job allocation, independent Conversation allocation and no-replace first-record publication. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { jobResult } from "../job/assertions.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { io } from "../../store/files.ts";
import { runIdEntropy, RUN_ID_ALPHABET, RUN_ID_ATTEMPTS } from "../../store/ids.ts";
import { code, fixture, job, rawRecords, saveRun } from "../fixtures.ts";
import { createConversationRunner, stage2Services } from "../conversation/fixtures.ts";
import { ConversationFile } from "../../conversation/files.ts";
import { Writer } from "../../job/writer.ts";

function bytesFor(body: string): Uint8Array {
  assert.equal(body.length, 8);
  return Uint8Array.from([...body].map(character => RUN_ID_ALPHABET.indexOf(character)));
}
async function finished(directory: string, runId: string, jobId: string): Promise<string> {
  const raw = rawRecords(runId, jobId); raw.push({ type: "job.end", status: "completed" });
  return saveRun(directory, runId, raw.result, jobId);
}
function conversationRunner(t: test.TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  const runner = createConversationRunner({ recordDirectory: f.directory, instructions: "Synthetic system", tools: [], ledgerFile: f.ledgerFile });
  t.after(async () => { try { await conversationTesting.releaseOwner(await realpath(f.directory)); } catch { /* The root may not exist. */ } });
  return runner;
}

test("candidates already named in the same Job directory or in another one are skipped by name", async t => {
  const f = await fixture(t);
  const same = await finished(f.directory, "r10000000", "example"), other = await finished(f.directory, "r20000000", "other");
  await f.runner.rebuildJobResults();
  const before = [await readFile(same), await readFile(other)];
  const draws = ["10000000", "20000000", "30000000"]; let calls = 0;
  t.mock.method(runIdEntropy, "bytes", () => bytesFor(draws[calls++]!));
  const result = jobResult(await f.runner.run(job(async () => {})));
  assert.equal(result.runId, "r30000000"); assert.equal(calls, 3);
  assert.deepEqual([await readFile(same), await readFile(other)], before);
  assert.deepEqual((await readdir(join(f.directory, "jobs", "example"))).sort(), ["r10000000.jsonl", "r30000000.jsonl"]);
});

test("an unfinished raw file reserves its name; hidden and foreign-extension names do not", async t => {
  const f = await fixture(t), folder = join(f.directory, "jobs", "example");
  const raw = rawRecords("r10000000", "example");
  await saveRun(f.directory, "r10000000", raw.result, "example", "{\"type\"");
  await writeFile(join(folder, ".r20000000.jsonl"), "", { mode: 0o600 }); await writeFile(join(folder, "r20000000.txt"), "", { mode: 0o600 });
  await f.runner.rebuildJobResults();
  const draws = ["10000000", "20000000"]; let calls = 0;
  t.mock.method(runIdEntropy, "bytes", () => bytesFor(draws[calls++]!));
  assert.equal(jobResult(await f.runner.run(job(async () => {}))).runId, "r20000000"); assert.equal(calls, 2);
});

test("a name exhausted in every attempt fails before publication and leaves history untouched", async t => {
  const f = await fixture(t), path = await finished(f.directory, "r11111111", "example");
  await f.runner.rebuildJobResults();
  const before = await readFile(path); let draws = 0, executed = 0;
  t.mock.method(runIdEntropy, "bytes", () => { draws++; return bytesFor("11111111"); });
  await assert.rejects(f.runner.run(job(async () => { executed++; })), cause => {
    code("IO_FAILED", false)(cause); assert.equal((cause as { runId?: string }).runId, undefined); return true;
  });
  assert.equal(draws, RUN_ID_ATTEMPTS); assert.equal(executed, 0);
  assert.deepEqual(await readFile(path), before); assert.deepEqual(await readdir(join(f.directory, "jobs", "example")), ["r11111111.jsonl"]);
});

test("Conversation creation proceeds while a Job allocation is stalled", async t => {
  const f = await fixture(t), conversations = conversationRunner(t, f);
  await mkdir(join(f.directory, "jobs", "other"), { recursive: true, mode: 0o700 });
  const lstat = io.lstat, stalled = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>(); let held = false;
  t.mock.method(io, "lstat", async (...args: Parameters<typeof io.lstat>) => {
    if (!held && /\/jobs\/other\/r[0-9a-z]{8}\.jsonl$/.test(String(args[0]))) { held = true; stalled.resolve(); await gate.promise; }
    return lstat(...args);
  });
  const running = f.runner.run(job(async () => {}));
  await stalled.promise;
  const handle = await conversations.createConversation();
  assert.match(handle.conversationId, /^r[0-9a-z]{8}$/);
  assert.equal((await conversations.listConversations()).length, 1);
  gate.resolve();
  assert.equal(jobResult(await running).status, "completed");
});

test("Job allocation proceeds while a Conversation owner holds its lock", async t => {
  const f = await fixture(t), conversations = conversationRunner(t, f);
  await conversations.createConversation();
  assert.equal(jobResult(await f.runner.run(job(async () => {}))).status, "completed");
});

test("Job publication refuses a final name that already exists and leaves the file untouched", async t => {
  const f = await fixture(t);
  await f.runner.run(job(async () => {}));
  const root = await realpath(f.directory), folder = join(root, "jobs", "example"), foreign = join(folder, "r11111111.jsonl");
  await writeFile(foreign, "FOREIGN\n", { mode: 0o600 });
  await assert.rejects(Writer.create(root, "example", "r11111111"), code("IO_FAILED"));
  assert.equal(await readFile(foreign, "utf8"), "FOREIGN\n");
  assert.ok((await readdir(folder)).every(name => !name.endsWith(".tmp")), "no temporary file is left behind");
});

test("Conversation publication refuses a final name that already exists and leaves the file untouched", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "run-id-conversation-"))); t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, "conversations"), foreign = join(folder, "r11111111.jsonl");
  await mkdir(folder, { mode: 0o700 }); await writeFile(foreign, "FOREIGN\n", { mode: 0o600 });
  await assert.rejects(ConversationFile.create(root, "r11111111", async () => {}, stage2Services), code("IO_FAILED"));
  assert.equal(await readFile(foreign, "utf8"), "FOREIGN\n");
  assert.deepEqual(await readdir(folder), ["r11111111.jsonl"]);
});

test("run-id.lock is no longer created", async t => {
  const f = await fixture(t);
  await f.runner.run(job(async () => {}));
  assert.deepEqual((await readdir(join(f.directory, "locks"))).sort(), ["jobs.lock"]);
});
