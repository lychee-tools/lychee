import { createConversationRunner, send } from "./fixtures.ts";
/** OS-backed ownership and restart recovery, independent of in-process maps. */
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { hangGuardMs } from "../hang-guard.ts";

import { conversationFixture, conversationRows, modelFixture, snapshot, until } from "./fixtures.ts";

function worker(directory: string, mode: string) {
  const child = fork(fileURLToPath(new URL("./process-worker.ts", import.meta.url)), [directory, mode], {
    execArgv: ["--experimental-strip-types", "--import", new URL("../fixtures/deny-network.ts", import.meta.url).href], stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const messages: Record<string, string>[] = []; let stderr = "";
  child.stderr!.on("data", data => { stderr += String(data); });
  child.on("message", message => messages.push(message as Record<string, string>));
  return { child, async wait(type: string): Promise<Record<string, string>> {
    const deadline = Date.now() + hangGuardMs;
    while (Date.now() < deadline) {
      const result = messages.find(message => message.type === type); if (result) return result;
      if (child.exitCode !== null || child.signalCode) assert.fail(`Child exited before ${type}: ${stderr}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return assert.fail(`Child timeout for ${type}: ${stderr}`);
  } };
}
async function kill(child: ChildProcess) { if (child.exitCode === null && !child.signalCode) { const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; } }

test("another process cannot execute; death releases ownership and recovery never replays the interrupted input", async t => {
  const model = modelFixture(t), f = await conversationFixture(t);
  const first = worker(f.recordDirectory, "hold"); t.after(() => kill(first.child));
  const accepted = await first.wait("accepted"); await first.wait("model");
  first.child.send({ type: "send", runId: accepted.runId, text: "B" }); await first.wait("queued");
  const other = worker(f.recordDirectory, "try"); t.after(() => kill(other.child));
  assert.equal((await other.wait("rejected")).code, "RUN_BUSY");
  await kill(first.child);
  const runner = createConversationRunner(f.options);
  const before = await snapshot(runner, accepted.runId);
  assert.equal(before.status, "running"); assert.deepEqual(before.pendingInputs.map(m => m.message), ["B"]); assert.equal(model.calls.length, 0);
  await send(runner, { runId: accepted.runId, text: "C" });
  const view = await until(runner, accepted.runId, v => v.status === "idle" && !v.pendingInputs.length && v.messages.filter(m => m.type === "turn.assistant").length === 2);
  const rows = await conversationRows(f.recordDirectory, accepted.runId);
  const interrupted = view.messages.flatMap(m => m.type === "turn.end" && m.status === "failed" && m.errorCode === "INTERRUPTED" ? [m.turnSequence] : []);
  const acceptedA = rows.filter(row => row.type === "turn.user" && row.message === "A");
  assert.equal(acceptedA.length, 1);
  assert.deepEqual(interrupted, [acceptedA[0].sequence]);
  assert.equal(model.calls.length, 2);
  assert.deepEqual(model.calls[0].native.input.at(-1), { role: "user", content: "B" });
  assert.deepEqual(model.calls.map(({ native }) => native.input.flatMap(item => "role" in item && item.role === "user" ? [item.content] : [])), [["B"], ["B", "C"]]);
});
