import { capturedFixtureTools, operation } from "./operation-fixtures.ts";
import { jsonObject } from "../record-view.ts";
/** Title is same-call model intent text, never executable guest input or a length-based query gate. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";

import type { JsonValue } from "@lychee-tools/contract";
import { type ToolContext, answer, conversationFixture, conversationRows, createConversationRunner, isToolResult, modelFixture, send, snapshot, until } from "./fixtures.ts";

test("title/code admission, unchanged model-call count and code-only SDK execution retain original titles everywhere", async t => {
  const model = modelFixture(t);
  const data = { description: "Synthetic read Service", audits: {}, operations: { read: operation("read", "Read", { type: "object" }, {}) },
    async clientFactory() { return { read: async () => null }; } };
  const { tools: [tool] } = capturedFixtureTools({ data });
  const f = await conversationFixture(t, { configureServices: () => ({ data }) });
  const titles = ["", " \n ", "R", "R".repeat(100), "Review todo items", "  Review\nraw records 😀e\u0301𠮷  ", "throw new Error('TITLE_MUST_NOT_EXECUTE');"];
  const code = "return typeof title;", valid = titles.map(title => ({ title, code }));
  const invalid: Record<string, JsonValue>[] = [{ code }, { title: null, code }, { title: 1, code }, { title: "Inspect", code, extra: false }];
  const args = [...invalid, ...valid], executed: string[] = [], execute = CodemodeSandbox.prototype.execute;
  t.mock.method(CodemodeSandbox.prototype, "execute", function(this: CodemodeSandbox, ...args: Parameters<typeof execute>) {
    executed.push(args[0]); return Reflect.apply(execute, this, args);
  });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: args.map((arguments_, index) => ({
    type: "tool.request", callId: `code_${index}`, data: { name: "run_code", arguments: arguments_ },
  })) } : answer();
  const { runId } = await send(f.runner, { text: "Synthetic title admission" });
  const view = await until(f.runner, runId, value => value.status === "idle"), results = view.messages.filter(isToolResult);
  assert.equal(model.calls.length, 2, "one tool-decision round and one final-answer round, no title summarizer");
  assert.equal(model.chatClients, 1, "the execution segment alone binds the primary model, not the tool scopes");
  assert.equal(model.auxiliary, 0); assert.deepEqual(executed, titles.map(() => code));
  assert.deepEqual(results.map(row => row.status), args.map((_, index) => index < invalid.length ? "failed" : "completed"));
  for (const row of results.slice(0, invalid.length)) assert.equal(jsonObject(row.result).code, "INVALID_ARGUMENT");
  for (const row of results.slice(invalid.length)) assert.deepEqual(structuredClone(row.result), { value: "undefined", output: [] });
  const publicArgs = view.messages.filter(row => row.type === "tool.request").map(row => row.arguments);
  assert.deepEqual(structuredClone(publicArgs), args);
  assert.deepEqual(model.calls[1].messages.filter(row => row.type === "tool.request").map(row => row.data.arguments), args);
  const rows = await conversationRows(f.recordDirectory, runId);
  assert.deepEqual(rows.filter(row=>row.type==="tool.request").map(row=>row.arguments),args);
  assert.deepEqual(rows.filter(row=>row.type==="tool.start").map(row=>row.callId),titles.map((_,index)=>`code_${index+invalid.length}`));
  assert.equal(rows.filter(row=>row.type==="service.audit"&&row.service==="chat"&&row.event==="chat.response").length,2);
  const path = join(f.recordDirectory, "conversations", `${runId}.jsonl`), bytes = await readFile(path);
  const reader = createConversationRunner(f.options);
  assert.deepEqual(await snapshot(reader, runId), view);
  assert.deepEqual(await readFile(path), bytes); assert.equal(executed.length, titles.length, "replay is observation, not execution");
  for (const arguments_ of invalid) await assert.rejects(async () => tool.execute(arguments_, {} as ToolContext));
  assert.equal(executed.length, titles.length, "standalone factory execution rejects the same invalid shape before guest setup");
});
