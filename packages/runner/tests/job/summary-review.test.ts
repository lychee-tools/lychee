import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createJobRunner, RunnerError } from "../../index.ts";
import { io } from "../../store/files.ts";
import type { TestContext } from "node:test";
import { temporaryHistory } from "../fixtures/temporary-history.ts";

async function fixture(t: TestContext) {
  const { directory } = await temporaryHistory(t);
  return { directory, runner: createJobRunner({ recordDirectory: directory, services: {} }) };
}
const job = { jobId: "example", async execute() {} };

for (const target of ["append", "rebuild"] as const) {
  test(`${target} retains the write failure when closing the summary file also fails`, async t => {
    const f = await fixture(t); await f.runner.run(job);
    const before = await readFile(join(f.directory, "results", "jobs", "example.jsonl"));
    const open = io.open, write = io.write, close = io.close, paths = new Map<number, string>(), broken = new Set<number>();
    t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
      const handle = await open(...args); paths.set(handle.fd, String(args[0])); return handle;
    });
    t.mock.method(io, "write", async (handle: FileHandle, bytes: Buffer) => {
      if (paths.get(handle.fd)?.includes("/results/")) { broken.add(handle.fd); throw new Error("PRIVATE_SUMMARY_WRITE_ROOT"); }
      return write(handle, bytes);
    });
    t.mock.method(io, "close", async (handle: FileHandle) => {
      const shouldFail = broken.delete(handle.fd); paths.delete(handle.fd); await close(handle);
      if (shouldFail) throw new Error("PRIVATE_SUMMARY_CLOSE_SECONDARY");
    });
    await assert.rejects(target === "append" ? f.runner.run(job) : f.runner.rebuildJobResults(), cause => {
      assert.ok(cause instanceof RunnerError);
      assert.equal(cause.code, "IO_FAILED");
      const diagnostic = JSON.stringify(cause.diagnostic);
      assert.match(diagnostic, /PRIVATE_SUMMARY_WRITE_ROOT/);
      assert.match(diagnostic, /PRIVATE_SUMMARY_CLOSE_SECONDARY/);
      return true;
    });
    assert.deepEqual(await readFile(join(f.directory, "results", "jobs", "example.jsonl")), before);
  });
}

test("rebuild retains corrupt-source diagnostics when unlocking also fails", async t => {
  const f = await fixture(t), run = await f.runner.run(job);
  const path = join(f.directory, "jobs", "example", `${run.runId}.jsonl`);
  await writeFile(path, "{broken}\n");
  const open = io.open, close = io.close, locks = new Set<number>();
  t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    const handle = await open(...args); if (String(args[0]).endsWith("/jobs.lock")) locks.add(handle.fd); return handle;
  });
  t.mock.method(io, "close", async (handle: FileHandle) => {
    const shouldFail = locks.delete(handle.fd); await close(handle);
    if (shouldFail) throw new Error("PRIVATE_SUMMARY_UNLOCK_SECONDARY");
  });
  await assert.rejects(f.runner.rebuildJobResults(), cause => {
    assert.ok(cause instanceof RunnerError); assert.equal(cause.code, "IO_FAILED");
    const diagnostic = JSON.stringify(cause.diagnostic);
    assert.match(diagnostic, /INVALID_DATA/);
    assert.match(diagnostic, /PRIVATE_SUMMARY_UNLOCK_SECONDARY/);
    return true;
  });
});
