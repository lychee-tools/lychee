import { liveRun, readSavedPrefix } from "./assertions.ts";

import { jobFailure, jobResult } from "./assertions.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { captureDiagnostic, createJobRunner, RunnerError } from "../../index.ts";
import type { Logger } from "../../index.ts";
import type { FixtureClients } from "../fixtures.ts";
import { createMessageBus } from "../fixtures/messages.ts";
import { io } from "../../store/files.ts";
import { code, fixture, job } from "../fixtures.ts";

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test("execution configuration rejects removed observation fields without invoking user code or creating history", async t => {
  const f = await fixture(t); let callbacks = 0;
  for (const onEvent of [undefined, null, 1, {}, () => { callbacks++; }]) {
    assert.throws(() => createJobRunner({ ...f.options, onEvent } as never), code("INVALID_ARGUMENT"));
  }
  assert.throws(() => createJobRunner({ ...f.options, get onEvent() { callbacks++; return () => {}; } } as never), code("INVALID_ARGUMENT"));
  for (const key of ["onPhase", "onStart"]) {
    assert.throws(() => createJobRunner({ ...f.options, [key]: () => { callbacks++; } }), code("INVALID_ARGUMENT"));
  }
  assert.equal(callbacks, 0);
  await assert.rejects(access(f.directory), { code: "ENOENT" });
});

for (const throws of [false, true]) test(`dependencies close before publication even when execution throws=${throws}`, async t => {
  const f = await fixture(t), delivered: string[] = [];
  let deps!: FixtureClients<"changed">, log!: Logger;
  const fault = new Error("ORIGINAL_JOB_FAILURE");
  const bus = createMessageBus({ messageTypes: ["changed"], async handler(message) {
    delivered.push(message); fault.message = "MUTATED_IN_HANDLER";
    await assert.rejects(log.info("late log"), code("CONTEXT_CLOSED", true));
    await assert.rejects(deps.messageBuffer.add("changed"), code("CONTEXT_CLOSED", true));
    await assert.rejects(deps.storage.read({}), code("CONTEXT_CLOSED", true));
    await assert.rejects(deps.ledger.sumAmounts({ amounts: [] }), code("CONTEXT_CLOSED", true));
  } });
  const runner = createJobRunner(f.withMessages(bus));
  const run = jobResult(await runner.run({ jobId: "closure", async execute(value, logger) {
    deps = value; log = logger; await value.messageBuffer.add("changed"); if (throws) throw fault;
  } }));
  assert.deepEqual(delivered, ["changed"]); assert.equal(run.status, throws ? "failed" : "completed");
  const entries = (await readSavedPrefix(runner, f.directory, run.runId))!;
  assert.equal(entries.at(-1)?.type, "job.end");
  assert.doesNotMatch(JSON.stringify(entries), /late log|MUTATED_IN_HANDLER/);
  if (throws) assert.match(JSON.stringify(entries), /ORIGINAL_JOB_FAILURE/);
});

test("run waits for publication and retains failure diagnostics before releasing the jobs lock", async t => {
  const f = await fixture(t), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const runner = createJobRunner(f.withMessages(createMessageBus({ messageTypes: ["changed"], async handler() {
    entered.resolve(); await release.promise; throw new Error("HANDLER_FAILURE");
  } })));
  let settled = false;
  const pending = runner.run({ jobId: "publishing", async execute({ messageBuffer }) { await messageBuffer.add("changed"); } })
    .finally(() => { settled = true; });
  try {
    await entered.promise; await tick(); assert.equal(settled, false);
    const active = await liveRun(f.directory); assert.equal(jobResult(await runner.getRunResult(active.runId)), null);
    assert.ok((await readSavedPrefix(runner, f.directory, active.runId))!.every(entry => entry.type !== "job.end"));
    await assert.rejects(runner.run({ jobId: "blocked", async execute() {} }), code("RUN_BUSY", false));
  } finally { release.resolve(); jobResult(await pending); }
  const run = jobResult(await pending); assert.equal(jobFailure(run)?.code, "JOB_FAILED");
  assert.match(JSON.stringify(await readSavedPrefix(runner, f.directory, run.runId)), /HANDLER_FAILURE/);
  assert.equal((jobResult(await runner.run({ jobId: "after", async execute() {} }))).status, "completed");
});

test("post-terminal readback failure preserves terminal facts and error phase, closes files and releases the lock", async t => {
  const f = await fixture(t), open = io.open, write = io.write;
  let ended = false, failure: RunnerError | undefined;
  t.mock.method(io, "write", async (...args: Parameters<typeof io.write>) => {
    const result = await write(...args);
    if (args[1].toString().includes('"type":"job.end"')) ended = true;
    return result;
  });
  const opening = t.mock.method(io, "open", async (...args: Parameters<typeof io.open>) => {
    if (ended && String(args[0]).endsWith(".jsonl")) throw new Error("READBACK_FAILURE");
    return open(...args);
  });
  await assert.rejects(f.runner.run(job(async () => {})), cause => {
    assert.ok(cause instanceof RunnerError); failure = cause;
    assert.equal(cause.code, "IO_FAILED"); assert.equal(cause.phase, "read"); assert.equal(cause.jobStarted, true);
    assert.match(JSON.stringify(cause.diagnostic), /READBACK_FAILURE/); return true;
  });
  opening.mock.restore(); assert.ok(failure?.runId);
  assert.equal(jobResult(await f.runner.getRunResult(failure.runId)), null);
  assert.equal((await readSavedPrefix(f.runner, f.directory, failure.runId)).at(-1)?.type, "job.end");
  await f.runner.rebuildJobResults();
  assert.equal(jobResult(await f.runner.getRunResult(failure.runId))?.status, "completed");
  assert.equal((jobResult(await f.runner.run(job(async () => {}, "after")))).status, "completed");
});

test("public diagnostics remain available independently of progress observation", () => {
  let getters = 0;
  const value = captureDiagnostic(Object.assign(new Error("Permission failed token=PRIVATE_SECRET"), { code: "EACCES", cause: new Error("root") }));
  assert.match(JSON.stringify(value), /EACCES|Permission failed/); assert.doesNotMatch(JSON.stringify(value), /PRIVATE_SECRET/);
  assert.ok(Object.isFrozen(value)); captureDiagnostic({ get message() { getters++; return "unsafe"; } }); assert.equal(getters, 0);
  const execute = readFileSync(join(import.meta.dirname, "../../job/execute.ts"), "utf8");
  assert.doesNotMatch(execute, /runObserver|onEvent|stage\(/);
});
