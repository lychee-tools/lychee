/** Persisted chat batch and tool kind, not today’s registry, govern replay admission. */
import assert from "node:assert/strict";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { checkConversationRecord } from "../../index.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { conversationJson } from "../../conversation/json.ts";
import { stringifyJson } from "../../json.ts";
import { code } from "../fixtures.ts";
import { answer, conversationFixture, createConversationRunner, modelFixture, noArguments, requestTool, send, snapshot, stop, until } from "./fixtures.ts";

for (const corruption of ["duplicate-response", "missing-response", "wrong-kind", "legacy-policy", "missing-kind"] as const)
  test(`raw policy provenance rejects ${corruption} without executing or repairing`, async t => {
    const model = modelFixture(t); let executed = 0;
    const f = await conversationFixture(t, { tools: [{ name: "lookup", description: "Read", parameters: noArguments, resultSchema: {}, execute() { executed++; return { status: "completed", result: null }; } }] });
    model.reply = () => model.calls.length === 1 ? requestTool("native-opaque") : answer();
    const { runId } = await send(f.runner, { text: "A" }); await until(f.runner, runId, view => view.status === "idle");
    const path = join(f.recordDirectory, "conversations", `${runId}.jsonl`);
    const rows = (await readFile(path, "utf8")).trimEnd().split("\n").map(line => {
      const row: unknown = JSON.parse(line); assert(checkConversationRecord(row)); return row;
    });
    const response = rows.find(row => row.type === "service.audit" && row.service === "chat" && row.event === "chat.response");
    const projection = rows.find(row => row.type === "tool.request");
    assert(response);
    assert(projection?.kind === "read" && projection.callId === "native-opaque");
    const responseIndex = rows.indexOf(response);
    assert.equal(rows[responseIndex + 1], projection);
    if (corruption === "duplicate-response") {
      const duplicate = { ...structuredClone(response), sequence: response.sequence + 1 };
      assert(checkConversationRecord(duplicate), "valid single-row envelope; duplicate attempt is a stream fault");
      rows.splice(responseIndex + 1, rows.length, duplicate);
    } else if (corruption === "missing-response") {
      rows.splice(responseIndex, 1);
      rows.forEach((row, i) => { row.sequence = i + 1; });
      assert(rows.every(checkConversationRecord), "projection without its completed chat batch is a stream fault");
    } else if (corruption === "wrong-kind") {
      projection.kind = "write"; assert(checkConversationRecord(projection), "its start now lacks an approval");
    } else if (corruption === "legacy-policy") {
      Object.assign(response, { toolKinds: { "native-opaque": "read" } });
      assert(!checkConversationRecord(response));
    } else {
      Reflect.deleteProperty(projection, "kind"); assert(!checkConversationRecord(projection));
    }
    await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
    const raw = rows.map(row => stringifyJson(row) + "\n").join("");
    await writeFile(path, raw); const cold = createConversationRunner({ ...f.options, tools: [] }), calls = model.calls.length;
    assert.ok(await cold.getConversation({ conversationId: runId }), "identity get does not scan corrupt bodies");
    await assert.rejects(snapshot(cold, runId), cause => {
      assert.ok(code("INVALID_DATA")(cause)); assert.equal((cause as { conversationId?: string }).conversationId, runId); return true;
    });
    await assert.rejects(cold.rebuildConversationResults(), code("INVALID_DATA"));
    await assert.rejects(stop(cold, { runId }), code("INVALID_DATA"));
    assert.equal(await readFile(path, "utf8"), raw); assert.equal(model.calls.length, calls); assert.equal(executed, 1);
  });

test("negative-zero capture byte budget matches the writer serialization, not ordinary JSON.stringify", () => {
  assert.equal(stringifyJson(-0), "-0"); assert.ok(Object.is(conversationJson(-0, 2), -0));
  assert.throws(() => conversationJson(-0, 1), code("INVALID_ARGUMENT"));
  assert.throws(() => conversationJson({ value: -0 }, Buffer.byteLength('{"value":0}')), code("INVALID_ARGUMENT"));
});
