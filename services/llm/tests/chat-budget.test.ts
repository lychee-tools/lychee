/** Charge working schemas individually and the final provider document as a whole. */
import assert from "node:assert/strict";
import test from "node:test";
import Ajv from "ajv";
import { chatToolsSha256 } from "../chat/tool-digest.ts";
import { captureChatJson } from "../chat/input.ts";
import { requestJsonLimits } from "../limits.ts";
import type { ChatFunctionTool } from "@lychee-tools/contract";
import type { LlmChatAuditEntry as ChatAuditEntry } from "../index.ts";
import { chatEvents, chatRequest, mockChatHttp, openChat, toolItem } from "./fixtures/chat.ts";
import { sse } from "./fixtures/http.ts";

const write = (parameters: ChatFunctionTool["parameters"], i = 0): ChatFunctionTool => ({
  type: "function", name: `write_${i}`, description: "Synthetic writer", parameters,
});
function conditional(wrappers: number) {
  let value: Record<string, unknown> = { type: "string" };
  for (let i = 0; i < wrappers; i++) value = { anyOf: [value] };
  return { type: "object", properties: { mode: { type: "string" }, value: { type: "string" } },
    required: ["mode", "value"], additionalProperties: false,
    if: { type: "object", properties: { mode: { not: { const: "off" } } }, required: ["mode"] },
    then: { type: "object", properties: { value }, required: ["value"] },
  };
}
function largePattern() {
  return { type: "object", properties: { value: { type: "string", pattern: `^(?=a)[${"a".repeat(880_000)}]$` } },
    required: ["value"], additionalProperties: false };
}

for (const wrappers of [60, 61]) test(`projectable domain conditional with ${wrappers} nested unions reaches Codex`, async t => {
  const parameters = conditional(wrappers);
  const args = { mode: "on", value: "valid" };
  assert.equal(new Ajv({ strict: true }).compile(parameters)(args), true);
  const request = { ...chatRequest(), tools: [write(parameters)] };
  if (wrappers === 61) assert.throws(() => captureChatJson(request), { code: "INVALID_REQUEST" });
  else assert.doesNotThrow(() => captureChatJson(request));
  const wire = await mockChatHttp(t, () => sse(...chatEvents([{ ...toolItem(JSON.stringify(args)), name: "write_0" }])));
  const audits: ChatAuditEntry[] = [], client = await openChat(t, async record => { audits.push(record); }, wire.credentials);
  t.after(() => client[Symbol.asyncDispose]());
  assert.equal((await client.chat(request)).status, "completed");
  assert.equal(wire.calls, 1);
  const { if: _if, then: _then, ...projected } = parameters; void _if; void _then;
  assert.deepEqual(wire.requests[0].tools, [{ ...write(projected), strict: true }]);
  assert.equal(audits[0].event, "chat.request");
  if (audits[0].event === "chat.request") assert.equal(audits[0].payload.toolsSha256, chatToolsSha256(wire.requests[0].tools));
});

test("twelve projectable business schemas exceeding the sum of wire bytes still reach Codex", async t => {
  const parameters = largePattern();
  assert.equal(new Ajv({ strict: true }).compile(parameters)({ value: "a" }), true);
  const request = { ...chatRequest(), tools: Array.from({ length: 12 }, (_, i) => write(parameters, i)) };
  assert.ok(Buffer.byteLength(JSON.stringify(write(parameters))) < 1_000_000);
  assert.ok(Buffer.byteLength(JSON.stringify(request)) > requestJsonLimits.standard.bytes);
  const wire = await mockChatHttp(t, () => sse(...chatEvents()));
  const audits: ChatAuditEntry[] = [], client = await openChat(t, async record => { audits.push(record); }, wire.credentials);
  t.after(() => client[Symbol.asyncDispose]());
  assert.equal((await client.chat(request)).status, "completed");
  assert.equal(wire.calls, 1);
  const body = wire.requests[0];
  assert.ok(Buffer.byteLength(JSON.stringify(body)) < 14_000);
  assert.deepEqual(body.tools, request.tools.map(tool => ({ ...tool,
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false }, strict: true,
  })));
  assert.equal(audits[0].event, "chat.request");
  if (audits[0].event === "chat.request") assert.equal(audits[0].payload.toolsSha256, chatToolsSha256(body.tools));
});

test("unprojectable declarations remain subject to the final aggregate byte, depth and node limits", async t => {
  const bytes = { ...largePattern(), additionalProperties: true };
  const depth = { ...conditional(61), additionalProperties: true };
  const nodes = { type: "object", additionalProperties: true, examples: Array(requestJsonLimits.standard.nodes / 2).fill(null) };
  const wire = await mockChatHttp(t, () => assert.fail("over-budget wire request was sent"));
  const audits: ChatAuditEntry[] = [], client = await openChat(t, async record => { audits.push(record); }, wire.credentials);
  t.after(() => client[Symbol.asyncDispose]());
  for (const [parameters, count] of [[bytes, 12], [depth, 1], [nodes, 2]] as const) {
    assert.doesNotThrow(() => captureChatJson(write(parameters)), "each individual tool is safe");
    const result = await client.chat({ ...chatRequest(), tools: Array.from({ length: count }, (_, i) => write(parameters, i)) });
    assert.ok(result.status === "failed");
    assert.equal(result.error.code, "INVALID_REQUEST");
  }
  assert.equal(wire.calls, 0);
  assert.deepEqual(audits.map(record => record.event), Array(3).fill("chat.response"));
});
