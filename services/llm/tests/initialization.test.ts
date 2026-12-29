import { createAuditScope, createClient } from "@lychee-tools/contract";
import type { LlmAuditEntry } from "../index.ts";
import { testAuditScope } from "./fixtures/audit-scope.ts";
import { emptyCredentials } from "./fixtures/credentials.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createModels, getSupportedThinkingLevels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { createLlmService, LlmAuditError } from "../index.ts";
import type { LlmGenerateRequest, LlmRequestRecord, LlmResponseRecord } from "../index.ts";
import { loadCodexRuntime } from "../pi/runtime.ts";
import { fixtureToken, mockLlmHttp, jsonResponse, sse } from "./fixtures/http.ts";

const request: LlmGenerateRequest = { instructions: "Return the given label.", input: "fixture",
  outputSchema: { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false } };

test("the Codex-only pi-ai catalog includes both Luna models without credentials or network", t => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("catalog lookup must stay offline"));
  const models = createModels({ credentials: new InMemoryCredentialStore() }); models.setProvider(openaiCodexProvider());
  assert.deepEqual(models.getProviders().map(p => p.id), ["openai-codex"]);
  for (const id of ["gpt-5.6-luna", "gpt-6-luna"]) {
    const model = models.getModel("openai-codex", id); assert.ok(model);
    assert.equal(model.api, "openai-codex-responses");
    assert.ok(getSupportedThinkingLevels(model).includes("medium"));
  }
});

test("offline HTTP fixtures reject requests for the former default model", async t => {
  const http = await mockLlmHttp(t, () => jsonResponse({ label: "fixture" }));
  await assert.rejects(globalThis.fetch("https://chatgpt.com/backend-api/codex/responses", {
    method: "POST", headers: { Authorization: `Bearer ${fixtureToken}` },
    body: JSON.stringify({ model: "gpt-5.6-luna" }),
  }), { code: "ERR_ASSERTION" });
  assert.equal(http.calls, 0);
});

test("public client performs no IO at construction, initializes after audit and reuses its runtime", async t => {
  const order: string[] = [], records: LlmResponseRecord[] = [];
  const http = await mockLlmHttp(t, body => {
    order.push("http"); assert.equal(body.model, "gpt-6-luna"); return jsonResponse({ label: "fixture" });
  });
  const read = http.credentials.read.bind(http.credentials);
  t.mock.method(http.credentials, "read", async (...args: Parameters<typeof read>) => {
    order.push("auth");
    return read(...args);
  });
  await using scope = testAuditScope<LlmAuditEntry>(async (entry) => {
    const { event, payload: r } = entry;
    if (event === "llm.request") {
      order.push("audit");
    }
    if (event === "llm.response") {
      records.push(r);
    }
  });
  await using client = await createClient({ service: createLlmService({ credentials: http.credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  assert.deepEqual(order, []);
  assert.equal((await client.generate(request)).status, "completed");
  assert.equal((await client.generate(request)).status, "completed");
  assert.deepEqual(order, ["audit", "auth", "http", "audit", "auth", "http"]);
  assert.equal(http.calls, 2); assert.equal(records[0].metadata.responseId, "response_fixture");
  assert.equal(records[0].metadata.model, "gpt-6-luna");
});

test("public PDF generation keeps native input_file and strict schema through pi-ai authentication", async t => {
  const input = { filename: "fixture.pdf", dataBase64: Buffer.from("%PDF-1.4\nfixture").toString("base64") };
  const http = await mockLlmHttp(t, body => {
    assert.deepEqual(body.input, [{ role: "user", content: [{ type: "input_file", filename: input.filename,
      file_data: `data:application/pdf;base64,${input.dataBase64}` }] }]);
    assert.equal(body.text.format.strict, true); assert.deepEqual(body.text.format.schema, request.outputSchema);
    return jsonResponse({ label: "fixture" });
  });
  await using scope = createAuditScope({ record: async () => {} });
  await using client = await createClient({ service: createLlmService({ credentials: http.credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  assert.equal((await client.generate({ ...request, input })).status, "completed");
  assert.equal(http.calls, 1);
});

test("text, PDF and hosted search use GPT-6 Luna medium in native requests and paired audit records", async t => {
  const source = { title: "Fixture", url: "https://example.com/fixture" };
  const http = await mockLlmHttp(t, body => {
    assert.equal(body.model, "gpt-6-luna"); assert.equal(body.reasoning?.effort, "medium");
    assert.equal(body.text.format.strict, true); assert.deepEqual(body.text.format.schema, request.outputSchema);
    if (body.tools.length === 0) return jsonResponse({ label: "fixture" });
    assert.deepEqual(body.tools, [{ type: "web_search" }]);
    return sse({ type: "response.completed", response: { id: "search_fixture", model: "gpt-6-luna", status: "completed", output: [
      { id: "ws1", type: "web_search_call", status: "completed", action: { type: "search", query: "fixture", sources: [{ type: "url", ...source }] } },
      { id: "msg1", type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: '{"label":"fixture"}', annotations: [] }] },
    ] } });
  });
  const before: LlmRequestRecord[] = [], after: LlmResponseRecord[] = [];
  await using scope = testAuditScope<LlmAuditEntry>(async (entry) => {
    const { event, payload: record } = entry;
    if (event === "llm.request") {
      before.push(record);
    }
    if (event === "llm.response") {
      after.push(record);
    }
  });
  await using client = await createClient({ service: createLlmService({ credentials: http.credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  assert.equal((await client.generate(request)).status, "completed");
  assert.equal((await client.generate({ ...request, input: { filename: "fixture.pdf", dataBase64: Buffer.from("%PDF-1.4\nfixture").toString("base64") } })).status, "completed");
  const searched = await client.search({ query: "public fixture", outputSchema: request.outputSchema });
  assert.ok(searched.status === "completed"); assert.deepEqual(searched.sources, [source]);
  assert.equal(http.calls, 3); assert.equal(before.length, 3); assert.equal(after.length, 3);
  assert.deepEqual(http.requests.map(body => body.tools.length ? "search" : body.input[0].content[0].type), ["input_text", "input_file", "search"]);
  assert.deepEqual(before.map(record => record.operation), ["generate", "generate", "search"]);
  for (const [index, record] of before.entries()) {
    assert.equal(record.provider, "openai-codex"); assert.equal(record.model, "gpt-6-luna");
    assert.equal(record.parameters.reasoningEffort, "medium"); assert.equal(record.timeoutMs, 300_000);
    assert.equal(after[index].callId, record.callId); assert.equal(after[index].metadata.model, "gpt-6-luna");
  }
});

test("a late native HTTP response cannot revive a timed-out public LLM call or emit another audit", async t => {
  let entered!: () => void, finish!: (response: Response) => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const http = await mockLlmHttp(t, async () => {
    entered(); return new Promise<Response>(resolve => { finish = resolve; });
  });
  const records: LlmResponseRecord[] = [];
  await using scope = testAuditScope<LlmAuditEntry>(async (entry) => { const { event, payload: record } = entry;  if (event === "llm.response") { records.push(record); } });
  await using client = await createClient({ service: createLlmService({ credentials: http.credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = client.generate(request); await started;
  t.mock.timers.tick(300_000);
  const response = await pending;
  assert.ok("error" in response); assert.equal(response.error.code, "TIMEOUT");
  const saved = structuredClone(records);
  finish(jsonResponse({ label: "late" })); await new Promise(resolve => setImmediate(resolve));
  assert.equal(http.calls, 1); assert.equal(records.length, 1); assert.deepEqual(records, saved);
});

test("preflight and failed audit never read injected credentials", async t => {
  const credentials = emptyCredentials();
  t.mock.method(credentials, "read", async () => assert.fail("must not read credentials"));
  t.mock.method(globalThis, "fetch", async () => assert.fail("must not send HTTP"));
  const scope = testAuditScope<LlmAuditEntry>(async ({ event }) => { if (event === "llm.request") { throw new Error("audit"); } });
  await using client = await createClient({ service: createLlmService({ credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  assert.equal((await client.generate({ ...request, instructions: "" })).status, "failed");
  await assert.rejects(client.generate(request), error => error instanceof LlmAuditError && error.phase === "beforeRequest");
  await client[Symbol.asyncDispose]();
  await assert.rejects(scope[Symbol.asyncDispose](), /Audit scope acknowledgement failed/);
});

test("authorization depends on the injected store, not empty or polluted process environments", () => {
  const worker = new URL("./fixtures/auth-isolation.ts", import.meta.url);
  for (const env of [{}, { OPENAI_API_KEY: "ambient-fixture-key", PI_CODING_AGENT_DIR: "file://invalid-host/private", HOME: "/dev/null" }]) {
    const child = spawnSync(process.execPath, ["--experimental-strip-types", fileURLToPath(worker)], { env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 20_000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), "injected-auth-ok");
  }
});

test("model admission and cancellation do not require a credential-store read", async t => {
  const credentials = emptyCredentials();
  t.mock.method(credentials, "read", async () => assert.fail("must not read credentials"));
  await assert.rejects(loadCodexRuntime("gpt-6-luna", AbortSignal.abort(), credentials), { name: "AbortError" });
  await assert.rejects(loadCodexRuntime("missing-model", new AbortController().signal, credentials), { code: "CONFIGURATION" });
});

test("missing, unreadable, or API-key credentials fail as authentication without exposing secret prose", async t => {
  const http = await mockLlmHttp(t, () => assert.fail("invalid auth must not send HTTP"));
  for (const read of [async () => undefined, async () => { throw new Error("PRIVATE_TOKEN"); },
    async () => ({ type: "api_key" as const, key: "!PRIVATE_TOKEN" })]) {
    const mock = t.mock.method(http.credentials, "read", read);
    let saved!: LlmResponseRecord;
    await using scope = testAuditScope<LlmAuditEntry>(async (entry) => { const { event, payload: r } = entry;  if (event === "llm.response") { saved = r; } });
    await using client = await createClient({ service: createLlmService({ credentials: http.credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
    const result = await client.generate(request);
    assert.ok("error" in result); assert.equal(result.error.code, "AUTHENTICATION");
    assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_TOKEN/);
    mock.mock.restore();
  }
});
