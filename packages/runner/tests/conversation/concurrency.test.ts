import { send } from "./fixtures.ts";
/** Independent conversations run concurrently; each file still consumes follow-ups serially. */
import assert from "node:assert/strict";
import test from "node:test";
import { hangGuardMs } from "../hang-guard.ts";
import { answer, conversationFixture, modelFixture, snapshot, until } from "./fixtures.ts";
import { createJobRunner } from "../../index.ts";
import { configuration, job } from "../fixtures.ts";

const wait = async (condition: () => boolean) => { const deadline = Date.now() + hangGuardMs; while (!condition()) { assert.ok(Date.now() < deadline, "Timed out"); await new Promise(resolve => setTimeout(resolve, 5)); } };

test("independent conversations exceed the former global cap while follow-ups stay serial", async t => {
  const model = modelFixture(t), f = await conversationFixture(t);
  const started: string[] = [], releases = new Map<string, () => void>(); let active = 0, peak = 0;
  model.reply = async request => {
    const user = request.messages.findLast(m => m.type === "user.message")!; assert.equal(user.type, "user.message");
    started.push(user.message); peak = Math.max(peak, ++active);
    await new Promise<void>(resolve => releases.set(user.message, resolve)); active--; return answer();
  };
  const a = await send(f.runner, { text: "A" }), b = await send(f.runner, { text: "B" });
  await wait(() => started.length === 2);
  const c = await send(f.runner, { text: "C" }); await wait(() => started.length === 3);
  await send(f.runner, { runId: a.runId, text: "A2" });
  assert.deepEqual(started.toSorted(), ["A", "B", "C"]); assert.equal((await snapshot(f.runner, c.runId)).status, "running");
  assert.deepEqual((await snapshot(f.runner, a.runId)).pendingInputs.map(input => input.message), ["A2"]);
  releases.get("A")!(); await wait(() => started.length === 4); assert.equal(started[3], "A2");
  releases.get("A2")!(); releases.get("B")!(); releases.get("C")!();
  for (const run of [a, b, c]) await until(f.runner, run.runId, v => v.status === "idle" && !v.pendingInputs.length && v.messages.some(m => m.type === "turn.assistant"));
  assert.equal(peak, 3);
});

test("a long Job run does not hold conversation execution or the short creation lock", async t => {
  modelFixture(t); const f = await conversationFixture(t), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const jobs = createJobRunner(configuration(f.recordDirectory, f.ledgerFile));
  const running = jobs.run(job(async () => { entered.resolve(); await release.promise; }));
  await entered.promise;
  const { runId } = await send(f.runner, { text: "Concurrent read-only question" });
  await until(f.runner, runId, v => v.status === "idle" && v.messages.length === 2);
  release.resolve(); assert.equal((await running).status, "completed");
});
