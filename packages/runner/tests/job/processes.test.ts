import { liveRun, readSavedPrefix } from "./assertions.ts";

import { jobResult, jobResults } from "./assertions.ts";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { testGuardMs } from "../hang-guard.ts";
import type { TestContext } from "node:test";
import { fixture } from "../fixtures.ts";

type Message = { event: string; code?: string; jobStarted?: boolean; result?: { status: string } };
function worker(t: TestContext, directory: string, behavior: string) {
  const child = fork(fileURLToPath(new URL("./process-worker.ts", import.meta.url)), [directory, behavior], {
    execArgv: ["--experimental-strip-types"], stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const messages: Message[] = [];
  const waiters: Array<{ event: string; resolve: (message: Message) => void }> = [];
  const exited = once(child, "exit");
  child.on("message", value => {
    const message = value as Message;
    const index = waiters.findIndex(w => w.event === message.event);
    if (index >= 0) waiters.splice(index, 1)[0].resolve(message);
    else messages.push(message);
  });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
  const message = (event: string): Promise<Message> => {
    const index = messages.findIndex(m => m.event === event);
    if (index >= 0) return Promise.resolve(messages.splice(index, 1)[0]);
    return new Promise(resolve => waiters.push({ event, resolve }));
  };
  return { child: child as ChildProcess, message, exited };
}

test("cross-process nonblocking exclusion and SIGKILL recovery preserve interrupted history", { timeout: testGuardMs }, async t => {
  const f = await fixture(t);
  const first = worker(t, f.directory, "hold");
  await first.message("entered");
  const entered = await liveRun(f.directory);
  assert.equal(jobResult(await f.runner.getRunResult(entered.runId)), null);
  const second = worker(t, f.directory, "finish");
  const busy = await second.message("error");
  assert.equal(busy.code, "RUN_BUSY"); assert.equal(busy.jobStarted, false);
  await second.exited;
  first.child.kill("SIGKILL"); await first.exited;
  const after = worker(t, f.directory, "finish");
  assert.equal((await after.message("result")).result?.status, "completed");
  await after.exited;
  assert.equal(jobResult(await f.runner.getRunResult(entered.runId)), null);
  assert.deepEqual((await readSavedPrefix(f.runner, f.directory, entered.runId))?.map(entry => entry.type), ["job.start", "job.log"]);
  const all = jobResults(await f.runner.listRunResults());
  assert.equal(all.length, 1);
  assert.deepEqual(new Set(all.map(r => r.status)), new Set(["completed"]));
});
