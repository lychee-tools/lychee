/** O_EXCL creation ownership and cleanup: names are not evidence that a temporary belongs to this Writer. */
import assert from "node:assert/strict";
import type { FileHandle } from "node:fs/promises";
import { chmod, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { RunnerError } from "../../index.ts";
import { io } from "../../store/files.ts";
import { code, fixture, job, isRawJobPath } from "../fixtures.ts";

function descriptors(t: TestContext) {
  const open = io.open, close = io.close, raw = new Set<number>(); let temporary = "", closes = 0;
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    const handle = await open(...args), path = String(args[0]);
    if (isRawJobPath(path) && path.endsWith(".tmp")) { temporary = path; raw.add(handle.fd); }
    return handle;
  });
  t.mock.method(io, "close", async (handle: FileHandle) => { if (raw.delete(handle.fd)) closes++; await close(handle); });
  return { raw, get temporary() { return temporary; }, get closes() { return closes; } };
}

async function startupFault(promise: Promise<unknown>, marker?: RegExp): Promise<RunnerError> {
  let fault: RunnerError | undefined;
  await assert.rejects(promise, cause => {
    code("IO_FAILED", false)(cause); assert.ok(cause instanceof RunnerError);
    assert.equal(cause.jobId, "example"); assert.ok(cause.runId);
    if (marker) assert.match(JSON.stringify(cause.diagnostic), marker);
    fault = cause; return true;
  });
  return fault!;
}

test("an O_EXCL name collision preserves the other creator's private file and never invokes business", async t => {
  const f = await fixture(t), open = io.open; let collision = "", calls = 0;
  const opening = t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    const path = String(args[0]);
    if (!collision && isRawJobPath(path) && path.endsWith(".tmp")) {
      collision = path; await writeFile(path, "OTHER_WRITER_PRIVATE_DATA", { mode: 0o600 });
    }
    return open(...args);
  });
  await startupFault(f.runner.run(job(async () => { calls++; })), /EEXIST/);
  assert.equal(calls, 0); assert.equal(await readFile(collision, "utf8"), "OTHER_WRITER_PRIVATE_DATA");
  assert.equal((await stat(collision)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(join(f.directory, "jobs", "example"))).filter(name => name.endsWith(".jsonl")), []);
  opening.mock.restore(); await f.runner.run(job(async () => { calls++; })); assert.equal(calls, 1);
});

test("replacement of a successfully created temporary before publication preserves the replacement and closes the actual fd", async t => {
  const f = await fixture(t), state = descriptors(t), sync = io.sync; let changed = false, original = "";
  t.mock.method(io, "sync", async (handle: FileHandle) => {
    await sync(handle);
    if (changed || !state.raw.has(handle.fd)) return;
    changed = true; original = state.temporary + ".original";
    await writeFile(original, await readFile(state.temporary), { mode: 0o600 });
    await writeFile(state.temporary + ".replacement", "REPLACEMENT_PRIVATE_DATA", { mode: 0o600 });
    await rename(state.temporary + ".replacement", state.temporary);
  });
  const fault = await startupFault(f.runner.run(job(async () => { assert.fail("must not execute"); })), /identity/);
  assert.equal(state.raw.size, 0); assert.equal(state.closes, 1); assert.ok(changed);
  assert.equal(await readFile(state.temporary, "utf8"), "REPLACEMENT_PRIVATE_DATA");
  assert.match(await readFile(original, "utf8"), /"type":"job.start"/);
  assert.match(JSON.stringify(fault.diagnostic), /start_cleanup_identity/);
});

for (const kind of ["permissions", "transient-stat"] as const) test(`successful O_EXCL followed by ${kind} validation failure cleans only its proven inode and closes the fd`, async t => {
  const f = await fixture(t), state = descriptors(t), open = io.open, inspect = io.stat;
  let injected = false;
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    const handle = await open(...args);
    if (kind === "permissions" && state.raw.has(handle.fd)) await chmod(state.temporary, 0o644);
    return handle;
  });
  t.mock.method(io, "stat", async (handle: FileHandle) => {
    if (kind === "transient-stat" && !injected && state.raw.has(handle.fd)) { injected = true; throw new Error("INITIAL_STAT_FAILED"); }
    return inspect(handle);
  });
  await startupFault(f.runner.run(job(async () => { assert.fail("must not execute"); })), kind === "permissions" ? /permissions/ : /INITIAL_STAT_FAILED/);
  assert.equal(state.raw.size, 0); assert.equal(state.closes, 1);
  await assert.rejects(stat(state.temporary), { code: "ENOENT" });
});

test("unprovable descriptor identity leaves the temporary for diagnosis, closes the fd and preserves primary plus cleanup faults", async t => {
  const f = await fixture(t), state = descriptors(t), inspect = io.stat; let faults = 0;
  t.mock.method(io, "stat", async (handle: FileHandle) => {
    if (state.raw.has(handle.fd)) throw new Error(++faults === 1 ? "INITIAL_STAT_FAILED" : "CLEANUP_STAT_FAILED");
    return inspect(handle);
  });
  const fault = await startupFault(f.runner.run(job(async () => { assert.fail("must not execute"); })), /INITIAL_STAT_FAILED/);
  assert.match(JSON.stringify(fault.diagnostic), /CLEANUP_STAT_FAILED/);
  assert.equal(state.raw.size, 0); assert.equal(state.closes, 1);
  assert.equal(await readFile(state.temporary, "utf8"), "");
});

test("write, unlink and close failures all remain diagnosable; cleanup still attempts to close its actual descriptor", async t => {
  const f = await fixture(t), state = descriptors(t), write = io.write, unlink = io.unlink, close = io.close;
  t.mock.method(io, "write", async (handle: FileHandle, bytes: Buffer) => {
    if (state.raw.has(handle.fd)) throw new Error("PRIMARY_START_WRITE"); return write(handle, bytes);
  });
  t.mock.method(io, "unlink", async (...args: Parameters<typeof io.unlink>) => {
    if (String(args[0]) === state.temporary) throw new Error("CLEANUP_UNLINK_FAILED"); return unlink(...args);
  });
  let closed = false;
  t.mock.method(io, "close", async (handle: FileHandle) => {
    const owned = state.raw.has(handle.fd); await close(handle);
    if (owned) { closed = true; throw new Error("CLEANUP_CLOSE_FAILED"); }
  });
  const fault = await startupFault(f.runner.run(job(async () => { assert.fail("must not execute"); })), /PRIMARY_START_WRITE/);
  const diagnostic = JSON.stringify(fault.diagnostic);
  assert.match(diagnostic, /CLEANUP_UNLINK_FAILED/); assert.match(diagnostic, /CLEANUP_CLOSE_FAILED/);
  assert.ok(closed); assert.equal(state.raw.size, 0); assert.equal(state.closes, 1);
  assert.equal(await readFile(state.temporary, "utf8"), "");
});

test("a temporary replaced during failure handling is not deleted by cleanup", async t => {
  const f = await fixture(t), state = descriptors(t), write = io.write; let changed = false;
  t.mock.method(io, "write", async (handle: FileHandle, bytes: Buffer) => {
    if (!changed && state.raw.has(handle.fd)) {
      changed = true; await rename(state.temporary, state.temporary + ".owned");
      await writeFile(state.temporary, "ANOTHER_CREATOR", { mode: 0o600 }); throw new Error("PRIMARY_START_WRITE");
    }
    return write(handle, bytes);
  });
  const fault = await startupFault(f.runner.run(job(async () => { assert.fail("must not execute"); })), /PRIMARY_START_WRITE/);
  assert.equal(await readFile(state.temporary, "utf8"), "ANOTHER_CREATOR");
  assert.match(JSON.stringify(fault.diagnostic), /start_cleanup_identity/);
  assert.equal(state.raw.size, 0); assert.equal(state.closes, 1);
});

test("a rename acknowledgement fault cannot delete an unrelated new file at the old temporary name", async t => {
  const f = await fixture(t), state = descriptors(t), renameFile = io.rename; let published = "";
  t.mock.method(io, "rename", async (...args: Parameters<typeof io.rename>) => {
    await renameFile(...args);
    if (String(args[0]) === state.temporary) {
      published = String(args[1]); await writeFile(state.temporary, "LATER_CREATOR_PRIVATE_DATA", { mode: 0o600 });
      throw new Error("RENAME_ACK_FAILED");
    }
  });
  const fault = await startupFault(f.runner.run(job(async () => { assert.fail("must not execute"); })), /RENAME_ACK_FAILED/);
  assert.ok(published); assert.match(await readFile(published, "utf8"), /"type":"job.start"/);
  assert.equal(await readFile(state.temporary, "utf8"), "LATER_CREATOR_PRIVATE_DATA");
  assert.match(JSON.stringify(fault.diagnostic), /start_cleanup_identity/);
  assert.equal(state.raw.size, 0); assert.equal(state.closes, 1);
});
