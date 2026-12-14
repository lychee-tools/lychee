import { jobResult } from "../job/assertions.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, link, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { io } from "../../store/files.ts";
import { runIdEntropy, RUN_ID_ATTEMPTS } from "../../store/ids.ts";
import { code, fixture, job, rawRecords, saveRun } from "../fixtures.ts";

for (const fault of ["entropy", "length", "collisions"] as const) {
  test(`failed ID allocation (${fault}) preserves history and releases the jobs lock`, async t => {
    const f = await fixture(t), raw = rawRecords("r00000000", "old-job");
    raw.push({ type: "job.end", status: "completed" });
    const path = await saveRun(f.directory, "r00000000", raw.result, "old-job"), before = await readFile(path);
    let draws = 0, executed = 0;
    const entropy = t.mock.method(runIdEntropy, "bytes", () => {
      draws++;
      if (fault === "entropy") throw new Error("PRIVATE_ENTROPY_FAILURE");
      return new Uint8Array(fault === "length" ? 7 : 8);
    });
    await assert.rejects(f.runner.run(job(async () => { executed++; })), cause => {
      code("IO_FAILED", false)(cause); assert.equal((cause as { runId?: string }).runId, undefined); return true;
    });
    assert.equal(executed, 0); assert.equal(draws, fault === "collisions" ? RUN_ID_ATTEMPTS : 1);
    assert.deepEqual(await readFile(path), before);
    assert.deepEqual(await readdir(join(f.directory, "jobs")), ["old-job"]);
    entropy.mock.restore();
    assert.equal((jobResult(await f.runner.run(job(async () => { executed++; })))).status, "completed");
    assert.equal(executed, 1);
  });
}

for (const kind of ["symlink", "permissions"] as const) {
  test(`allocation rejects unsafe history descendants (${kind}) before drawing an ID`, async t => {
    const f = await fixture(t), runs = join(f.directory, "jobs"), folder = join(runs, "unsafe");
    await mkdir(runs, { recursive: true, mode: 0o700 });
    const outside = join(f.parent, "outside");
    await mkdir(outside, { mode: 0o700 });
    const marker = join(outside, "r00000000.jsonl"); await writeFile(marker, "PRIVATE_MARKER", { mode: 0o600 });
    if (kind === "symlink") await symlink(outside, folder);
    else { await mkdir(folder, { mode: 0o700 }); await chmod(folder, 0o755); }
    let draws = 0, executed = 0;
    t.mock.method(runIdEntropy, "bytes", () => { draws++; return new Uint8Array(8); });
    await assert.rejects(f.runner.run(job(async () => { executed++; })), code("IO_FAILED", false));
    assert.equal(draws, 0); assert.equal(executed, 0);
    assert.equal(await readFile(marker, "utf8"), "PRIVATE_MARKER");
    await rm(folder, { recursive: true });
    assert.equal((jobResult(await f.runner.run(job(async () => { executed++; })))).runId, "r00000000");
    assert.equal(executed, 1);
  });
}

for (const kind of ["symlink", "hardlink", "fifo", "directory", "permissions"] as const) {
  test(`allocation rejects unsafe published record identities (${kind}) without reading content`, async t => {
    const f = await fixture(t), folder = join(f.directory, "jobs", "unsafe"), path = join(folder, "r00000000.jsonl");
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const outside = join(f.parent, "outside.jsonl"); await writeFile(outside, "PRIVATE_MARKER", { mode: 0o600 });
    if (kind === "symlink") await symlink(outside, path);
    else if (kind === "hardlink") await link(outside, path);
    else if (kind === "fifo") execFileSync("mkfifo", ["-m", "600", path]);
    else if (kind === "directory") await mkdir(path, { mode: 0o700 });
    else { await writeFile(path, "PRIVATE_MARKER", { mode: 0o600 }); await chmod(path, 0o644); }
    let draws = 0, executed = 0;
    t.mock.method(runIdEntropy, "bytes", () => { draws++; return new Uint8Array(8).fill(1); });
    await assert.rejects(f.runner.run(job(async () => { executed++; })), code("IO_FAILED", false));
    assert.equal(draws, 0); assert.equal(executed, 0);
    assert.equal(await readFile(outside, "utf8"), "PRIVATE_MARKER");
    await rm(path, { recursive: true });
    assert.equal((jobResult(await f.runner.run(job(async () => { executed++; })))).runId, "r11111111");
    assert.equal(executed, 1);
  });
}

test("unreadable history fails allocation before entropy, then permits a later run", async t => {
  const f = await fixture(t), runs = join(f.directory, "jobs");
  await mkdir(runs, { recursive: true, mode: 0o700 });
  const canonicalRuns = await realpath(runs), original = io.readdir;
  const blocked = t.mock.method(io, "readdir", async (...args: Parameters<typeof io.readdir>) => {
    if (args[0] === canonicalRuns) throw Object.assign(new Error("PRIVATE_READ_DENIED"), { code: "EACCES" });
    return Reflect.apply(original, io, args);
  });
  let draws = 0;
  t.mock.method(runIdEntropy, "bytes", () => { draws++; return new Uint8Array(8); });
  await assert.rejects(f.runner.run(job(async () => { assert.fail("must not execute"); })), code("IO_FAILED", false));
  assert.equal(draws, 0);
  blocked.mock.restore();
  assert.equal((jobResult(await f.runner.run(job(async () => {})))).runId, "r00000000");
});
