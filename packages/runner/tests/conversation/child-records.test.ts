import { outcomeFields } from "./fixture-fields.ts";
import { requireRecord } from "../record-view.ts";
/** Child Job streams are trusted-tool resources, scoped separately from Job and Conversation execution. */
import assert from "node:assert/strict";
import { type ConversationToolContext, isToolResult } from "./fixtures.ts";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { createJobRunner } from "../../index.ts";
import type { JobRecord } from "../../index.ts";
import { code, configuration, job } from "../fixtures.ts";
import { answer, conversationFixture, modelFixture, noArguments, requestTool, send, stop, until } from "./fixtures.ts";

async function liveJob(f: Awaited<ReturnType<typeof conversationFixture>>) {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), jobs = createJobRunner(configuration(f.recordDirectory, f.ledgerFile));
  const running = jobs.run(job(async () => { entered.resolve(); await release.promise; }));
  void running.catch(() => {}); await entered.promise;
  const names = await readdir(join(f.recordDirectory, "jobs", "example"));
  const runId = names.find(name => name.endsWith(".jsonl"))!.slice(0, -6);
  return { runId, jobs, async finish() { release.resolve(); return running; } };
}

for (const closing of ["return", "stop"] as const) test(`tool ${closing} closes a waiting child reader and leaves the Job alive`, async t => {
  const model = modelFixture(t), entered = Promise.withResolvers<void>();
  let runId = "", retained!: ConversationToolContext, waiting!: Promise<IteratorResult<JobRecord>>, head!: IteratorResult<JobRecord>, completed = false;
  const f = await conversationFixture(t, { tools: [{ name: "lookup", description: "Read job records", parameters: noArguments, resultSchema: { type: "boolean" },
    async execute(_args, context) {
      retained = context;
      assert.deepEqual(Object.keys(context.jobs).sort(), ["getRunResult", "listJobs", "listRunResults", "subscribeRecords"]);
      const reader = context.jobs.subscribeRecords({ runId, signal: context.abortSignal })[Symbol.asyncIterator]();
      head = await reader.next();
      waiting = reader.next(); entered.resolve();
      if (closing === "stop") assert.equal((await waiting).done, true);
      return { status: "completed", result: true };
    } }] });
  const live = await liveJob(f); runId = live.runId;
  model.reply = () => model.calls.length === 1 ? requestTool() : answer();
  try {
    const accepted = await send(f.runner, { text: "Read the active Job" }); await entered.promise;
    assert.ok(!head.done && head.value.type === "job.start");
    assert.equal(head.value.jobId, "example");
    assert.equal(Object.hasOwn(head.value, "data"), false);
    if (closing === "stop") await stop(f.runner, accepted);
    const view = await until(f.runner, accepted.runId, value => value.status === "idle");
    assert.equal((await waiting).done, true); assert.equal(requireRecord(view.messages.find(isToolResult), "tool.response").result, true);
    const last = view.messages.at(-1);
    if (closing === "stop") assert(last?.type === "turn.end" && last.status === "stopped");
    else assert.equal(last?.type, "turn.assistant");
    assert.equal(retained.abortSignal.aborted, closing === "stop");
    assert.throws(() => retained.jobs.subscribeRecords({ runId, signal: new AbortController().signal }), code("CONTEXT_CLOSED"));
    assert.equal(await live.jobs.getRunResult(runId), null, "closing child observation does not finish the Job");
    completed = true;
  } finally { assert.equal((await live.finish()).status, "completed"); }
  assert.equal(completed, true);
});

test("trusted tools may consume a child stream internally, and return only JSON without mutation capabilities", async t => {
  const model = modelFixture(t); let runId = "", waiting!: Promise<IteratorResult<JobRecord>>, bound!: ConversationToolContext;
  const query = { name: "lookup", description: "Read one Job record in the trusted native scope", parameters: noArguments, resultSchema: { type: "number" as const },
    async execute(_args: unknown, context: ConversationToolContext) {
      bound = context; assert.equal("run" in context.jobs, false); assert.equal("applyChanges" in context.clients.storage!, false);
      const reader = context.jobs.subscribeRecords({ runId, signal: context.abortSignal })[Symbol.asyncIterator]();
      const first = await reader.next(); assert(!first.done && first.value.type === "job.start");
      assert.equal(first.value.jobId, "example"); waiting = reader.next();
      return { status: "completed" as const, result: first.value.sequence };
    } };
  const f = await conversationFixture(t, { tools: [query] }), live = await liveJob(f); runId = live.runId;
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [{ type: "tool.request", callId: "nested", data: { name: "lookup", arguments: {} } }] } : answer();
  try {
    const accepted = await send(f.runner, { text: "Read Job context" });
    const view = await until(f.runner, accepted.runId, value => value.status === "idle");
    assert.deepEqual(outcomeFields(view.messages.find(isToolResult)!), { status: "completed", result: 1 });
    assert.equal((await waiting).done, true);
    assert.throws(() => bound.jobs.subscribeRecords({ runId, signal: new AbortController().signal }), { code: "CONTEXT_CLOSED" });
    assert.equal(await live.jobs.getRunResult(runId), null);
  } finally { await live.finish(); }
});
