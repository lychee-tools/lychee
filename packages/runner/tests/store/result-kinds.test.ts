import { jobResult, jobResults } from "../job/assertions.ts";
/** Both execution models publish results in separate kind folders under results/ and own independent locks. */
import assert from "node:assert/strict";
import { chmod, link, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { createJobRunner } from "../../index.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { io } from "../../store/files.ts";
import { runIdEntropy } from "../../store/ids.ts";
import { code, configuration, fixture, job } from "../fixtures.ts";
import { createConversationRunner, conversationFixture, modelFixture, until } from "../conversation/fixtures.ts";

/** Fail even on metadata inspection, including attempted atomic replacement of another model's files. */
function forbidPaths(t: TestContext, forbidden: readonly string[]) {
  const open = io.open, lstat = io.lstat, rename = io.rename, unlink = io.unlink;
  const check = (path: unknown) => assert.ok(!forbidden.includes(String(path)), `Cross-namespace access: ${String(path)}`);
  const mocks = [
    t.mock.method(io, "open", (...args: Parameters<typeof io.open>) => { check(args[0]); return open(...args); }),
    t.mock.method(io, "lstat", (...args: Parameters<typeof io.lstat>) => { check(args[0]); return lstat(...args); }),
    t.mock.method(io, "rename", (...args: Parameters<typeof io.rename>) => { check(args[0]); check(args[1]); return rename(...args); }),
    t.mock.method(io, "unlink", (...args: Parameters<typeof io.unlink>) => { check(args[0]); return unlink(...args); }),
  ];
  return () => { for (const mock of mocks) mock.mock.restore(); };
}

test("same-root Job name equals conversation runId: create/append/query/rebuild stay isolated with independent locks", async t => {
  const model = modelFixture(t), f = await conversationFixture(t), conversation = await f.runner.createConversation();
  const runId = conversation.conversationId;
  await conversation.sendMessage({ text: "A" });
  await until(f.runner, runId, value => value.status === "idle");
  const root = await realpath(f.recordDirectory), jobFolder = join(root, "results", "jobs"), conversationFolder = join(root, "results", "conversations");
  const conversationPath = join(conversationFolder, `${runId}.jsonl`), source = join(root, "conversations", `${runId}.jsonl`);
  const jobPath = join(jobFolder, `${runId}.jsonl`), jobs = createJobRunner(configuration(root, f.ledgerFile));
  const first = jobResult(await jobs.run(job(async () => {}, runId))), second = jobResult(await jobs.run(job(async () => {}, runId)));
  assert.deepEqual((await readFile(jobPath, "utf8")).trim().split("\n").map(line => JSON.parse(line)), [first, second]);
  await conversation.sendMessage({ text: "B" }); await until(f.runner, runId, value => value.status === "idle" && value.messages.length === 4);
  const summary = await conversation.getSummary(), conversationBytes = await readFile(conversationPath);
  assert.equal(summary.runCount, 2); assert.equal(model.calls.length, 2);
  assert.deepEqual(await readdir(jobFolder), [`${runId}.jsonl`]); assert.deepEqual(await readdir(conversationFolder), [`${runId}.jsonl`]);
  for (const folder of [join(root, "results"), jobFolder, conversationFolder]) assert.equal((await stat(folder)).mode & 0o777, 0o700);
  for (const path of [jobPath, conversationPath]) assert.equal((await stat(path)).mode & 0o777, 0o600);
  const beforeConversation = await stat(conversationPath), beforeSource = await readFile(source);
  let restore = forbidPaths(t, [conversationPath, source]);
  try {
    await jobs.rebuildJobResults(); // Conversation execution owner still holds conversations.lock.
    assert.deepEqual(jobResult(await jobs.getRunResult(first.runId)), first);
    assert.equal((await jobs.listJobs())[0].runCount, 2); assert.equal((jobResults(await jobs.listRunResults())).length, 2);
  } finally { restore(); }
  assert.equal((await stat(conversationPath)).ino, beforeConversation.ino);
  assert.deepEqual(await readFile(conversationPath), conversationBytes);
  await conversationTesting.releaseOwner(root);
  const cold = createConversationRunner(f.options), jobBytes = await readFile(jobPath), beforeJob = await stat(jobPath);
  restore = forbidPaths(t, [jobPath, join(root, "jobs", runId, `${first.runId}.jsonl`), join(root, "jobs", runId, `${second.runId}.jsonl`)]);
  try { await cold.rebuildConversationResults(); assert.deepEqual(await cold.listConversations(), [summary]); }
  finally { restore(); }
  assert.equal((await stat(jobPath)).ino, beforeJob.ino); assert.deepEqual(await readFile(jobPath), jobBytes);
  assert.deepEqual(await readFile(conversationPath), conversationBytes); assert.deepEqual(await readFile(source), beforeSource);
  // The inverse lock direction also remains independent while a Job is executing.
  jobResult(await jobs.run(job(async () => { await cold.rebuildConversationResults(); }, runId)));
  await writeFile(jobPath, "bad Job summary\n");
  restore = forbidPaths(t, [jobPath]);
  try { await cold.rebuildConversationResults(); }
  finally { restore(); }
  assert.equal(await readFile(jobPath, "utf8"), "bad Job summary\n");
  const open = io.open, opened: string[] = [], readdirMock = t.mock.method(io, "readdir", () => { throw new Error("Target get enumerated history"); });
  const openMock = t.mock.method(io, "open", (...args: Parameters<typeof io.open>) => { opened.push(String(args[0])); return open(...args); });
  try { assert.deepEqual(await conversation.getSummary(), summary); assert.deepEqual(opened, [conversationPath]); }
  finally { openMock.mock.restore(); readdirMock.mock.restore(); }
  assert.equal(model.calls.length, 2);
});

test("Conversation allocation skips orphan derived basenames without reading or reusing old result bytes", async t => {
  const f = await conversationFixture(t), folder = join(f.recordDirectory, "results", "conversations");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const orphan = join(folder, "r00000000.jsonl");
  const bytes = "PRIVATE_ORPHAN_DERIVED_CONTENT\n"; await writeFile(orphan, bytes, { mode: 0o600 });
  let draws = 0; t.mock.method(runIdEntropy, "bytes", () => new Uint8Array(8).fill(draws++ ? 1 : 0));
  const open = io.open;
  const opened = t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    assert.notEqual(String(args[0]), join(await realpath(folder), "r00000000.jsonl"), "allocation must only inspect orphan metadata");
    return open(...args);
  });
  const conversation = await f.runner.createConversation();
  assert.equal(conversation.conversationId, "r11111111"); assert.equal(draws, 2);
  assert.equal((await conversation.getSummary()).runCount, 0);
  const jobs = createJobRunner(configuration(f.recordDirectory, f.ledgerFile));
  const run = jobResult(await jobs.run(job(async () => {})));
  assert.equal(run.runId, conversation.conversationId, "Job IDs occupy an independent namespace");
  assert.equal((await conversation.getSummary()).runCount, 0);
  assert.deepEqual(await jobs.getRunResult(run.runId), run);
  opened.mock.restore(); assert.equal(await readFile(orphan, "utf8"), bytes);
});

for (const kind of ["corrupt", "partial", "permissions", "symlink", "hardlink", "directory"] as const) test(`Job rebuild ignores the Conversation result folder (${kind}) without inspecting or replacing it`, async t => {
  const f = await fixture(t), run = jobResult(await f.runner.run(job(async () => {})));
  const root = await realpath(f.directory), folder = join(root, "results", "conversations"), path = join(folder, "bad name.jsonl");
  await mkdir(folder, { mode: 0o700 });
  const outside = join(f.parent, "outside"); await writeFile(outside, "bad unrelated content\n", { mode: 0o600 });
  if (kind === "directory") await mkdir(path, { mode: 0o700 });
  else if (kind === "symlink") await symlink(outside, path);
  else if (kind === "hardlink") await link(outside, path);
  else { await writeFile(path, kind === "partial" ? '{"torn":' : "bad unrelated content\n", { mode: 0o600 }); if (kind === "permissions") await chmod(path, 0o644); }
  const restore = forbidPaths(t, [path, outside]);
  try {
    await f.runner.rebuildJobResults(); await f.runner.rebuildJobResults({ jobId: "example" });
    assert.deepEqual(jobResults(await f.runner.listRunResults()), [run]);
  } finally { restore(); }
  assert.equal(await readFile(outside, "utf8"), "bad unrelated content\n");
  if (kind === "directory") assert.ok((await stat(path)).isDirectory());
  else assert.equal(await readFile(path, "utf8"), kind === "partial" ? '{"torn":' : "bad unrelated content\n");
});

for (const orphan of [false, true]) test(`Job named conversation ${orphan ? "orphan" : "normal"} result file is an ordinary Job result in whole-root rebuild`, async t => {
  const f = await fixture(t), run = jobResult(await f.runner.run(job(async () => {}, "conversation")));
  const path = join(f.directory, "results", "jobs", "conversation.jsonl"), folder = join(f.directory, "results", "conversations");
  await mkdir(folder, { mode: 0o700 });
  const other = join(folder, "r00000001.jsonl"); await writeFile(other, "bad Conversation summary\n", { mode: 0o600 });
  if (orphan) await rm(join(f.directory, "jobs", "conversation"), { recursive: true });
  else await writeFile(path, "bad Job summary\n");
  await f.runner.rebuildJobResults();
  assert.equal(await readFile(path, "utf8"), orphan ? "" : JSON.stringify(run) + "\n");
  assert.equal(await readFile(other, "utf8"), "bad Conversation summary\n");
  assert.deepEqual(jobResults(await f.runner.listRunResults()), orphan ? [] : [run]);
});

test("dotted result basenames are invalid Job names", async t => {
  const f = await fixture(t); jobResult(await f.runner.run(job(async () => {})));
  await writeFile(join(f.directory, "results", "jobs", "other.invalid.jsonl"), "bad\n", { mode: 0o600 });
  await assert.rejects(f.runner.rebuildJobResults(), code("INVALID_DATA"));
});
