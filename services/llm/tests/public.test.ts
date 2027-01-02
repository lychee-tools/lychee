import { createAuditScope, createClient } from "@lychee-tools/contract";
import type { LlmAuditEntry } from "../index.ts";
import { testAuditScope } from "./fixtures/audit-scope.ts";
import { emptyCredentials } from "./fixtures/credentials.ts";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import * as Llm from "../index.ts";
import { createLlmClient as createInternalClient } from "../client.ts";
import type { LlmGenerateRequest, LlmRequestRecord } from "../index.ts";
import type { ModelSettings } from "../pi/settings.ts";

const settings: ModelSettings = { provider: "openai-codex", model: "gpt-6-luna", thinking: "medium", reasoning: "medium" };

const request = (): LlmGenerateRequest => ({ instructions: "Return a label.", input: "fixture",
  outputSchema: { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false } });

test("unrecorded local refusals do not need audit entropy", async t => {
  t.mock.method(crypto, "randomUUID", () => assert.fail("No audit entropy needed"));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await using client = createInternalClient(emptyCredentials(), settings, 300_000);
  assert.equal((await client.generate(null as never)).status, "failed");
});

test("importing the LLM public entry does not initialize providers or perform application IO", () => {
  const entry = new URL("../index.ts", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import net from "node:net";
    import { syncBuiltinESMExports } from "node:module";

    const attempts = [];
    let readingModule = false;
    function forbid(operation) {
      attempts.push(operation);
      throw new Error("Unexpected import-time IO: " + operation);
    }
    for (const api of [fs, fs.promises]) for (const name of Object.keys(api)) {
      if (!/^(?:access|createReadStream|createWriteStream|exists|open|readFile|readdir|readlink|stat|lstat|writeFile|mkdir)(?:Sync)?$/.test(name)) continue;
      const original = api[name];
      api[name] = function (...args) {
        // Node still has to resolve and read module source files.
        if (readingModule) return Reflect.apply(original, this, args);
        if (!new Error().stack.split("\\n")[2]?.includes("node:internal/modules/")) return forbid(name);
        readingModule = true;
        try { return Reflect.apply(original, this, args); }
        finally { readingModule = false; }
      };
    }
    syncBuiltinESMExports();
    globalThis.fetch = () => forbid("fetch");
    net.Socket.prototype.connect = () => forbid("connect");
    const llm = await import(${JSON.stringify(entry)});
    assert.equal(typeof llm.createLlmService, "function");
    assert.equal(typeof llm.createChatService, "function");
    assert.deepEqual(attempts, []);
  `], { encoding: "utf8", timeout: 15_000, env: { ...process.env, NODE_OPTIONS: "", PI_CODING_AGENT_DIR: "/dev/null" } });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test("the sole public entry has exactly the supported runtime exports", () => {
  assert.deepEqual(Object.keys(Llm).sort(), [
    "ChatAuditError", "LlmAuditError", "checkLlmUsageTotals", "createChatService", "createLlmService",
    "llmUsageTotalsSchema", "summarizeChatAudit", "summarizeLlmAudit",
  ]);
  assert(Object.isFrozen(Llm.llmUsageTotalsSchema));
  assert(Object.isFrozen(Llm.llmUsageTotalsSchema.properties.tokenUsage));
});

test("the sole public entry has exactly the supported type-only exports", () => {
  // At runtime type-only exports are erased, and keyof typeof import(...) cannot see them.
  const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
  const program = ts.createProgram([entry], { noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true });
  const checker = program.getTypeChecker(), source = program.getSourceFile(entry);
  assert(source);
  const module = checker.getSymbolAtLocation(source);
  assert(module);
  const names = checker.getExportsOfModule(module).map(symbol => symbol.getName()).filter(name => !Object.hasOwn(Llm, name));
  assert.deepEqual(names.sort(), [
    "ChatModel", "ChatOutputItem", "ChatRequest", "ChatResult", "CredentialStore", "JsonObject", "JsonSchema", "JsonValue",
    "LlmAuditEntry", "LlmChatAuditEntry", "LlmClient", "LlmError", "LlmGenerateRequest", "LlmGenerateRequestRecord",
    "LlmGenerateResponse", "LlmGenerateResponseRecord", "LlmMetadata", "LlmModelConfig", "LlmPdfInput", "LlmRequestRecord",
    "LlmResponseRecord", "LlmSearchRequest", "LlmSearchRequestRecord", "LlmSearchResponse", "LlmSearchResponseRecord",
    "LlmService", "LlmServiceOptions", "LlmTokenUsage", "LlmUsageTotals", "LlmWebSearchUsage",
  ]);
});

test("public clients expose their declared methods", async () => {
  await using scope = createAuditScope({ record: async () => {} });
  await using client = await createClient({ service: Llm.createLlmService({ credentials: emptyCredentials(), model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  assert.deepEqual(Object.keys(client), ["generate", "search"]);
  await using chatScope = createAuditScope({ record: async () => {} });
  await using chat = await createClient({ service: Llm.createChatService({ credentials: emptyCredentials(), model: { id: "gpt-6.1-terra", thinking: "high" }, timeoutMs: 300_000 }), scope: chatScope, source: "chat" });
  assert.deepEqual(Object.keys(chat), ["chat"]);
  await chat[Symbol.asyncDispose]();
  // Local schema rejection exercises the bound model without loading credentials or making a network call.
  const result = await client.generate({ ...request(), outputSchema: { type: "string" } });
  assert.ok("error" in result); assert.equal(result.error.code, "UNSUPPORTED_SCHEMA");
});

test("the public Service and internal constructor reject alternate execution backends", async () => {
  let invoked = 0;
  const backend = { prepare() { invoked++; }, prepareChat() { invoked++; } };
  assert.throws(() => Reflect.apply(Llm.createLlmService, undefined, [backend]), TypeError);
  await assert.rejects(Reflect.apply(Llm.createLlmService({ credentials: emptyCredentials(), model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }).clientFactory, undefined, [backend]), TypeError);
  assert.throws(() => Reflect.apply(createInternalClient, undefined, [emptyCredentials(), settings, 300_000, backend]), TypeError);
  assert.throws(() => Reflect.apply(createInternalClient, undefined, [emptyCredentials(), settings, 300_000, {}, backend]), TypeError);
  assert.throws(() => Reflect.apply(createInternalClient, undefined, [emptyCredentials(), settings, 300_000, { adapter: backend }]), TypeError);
  assert.equal(invoked, 0);
});

test("public client records the bound model before initialization", async () => {
  let saved!: LlmRequestRecord;
  const scope = testAuditScope<LlmAuditEntry>(async (entry) => {
    const { event, payload: record } = entry;
    if (event === "llm.request") {
      saved = structuredClone(record);
      throw new Error("Stop before authentication/inference in this offline test.");
    }
  });
  await using client = await createClient({ service: Llm.createLlmService({ credentials: emptyCredentials(), model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: "llm" });
  await assert.rejects(() => client.generate(request()), error => {
    assert.ok(error instanceof Llm.LlmAuditError); assert.equal(error.phase, "beforeRequest");
    assert.deepEqual(error.record, saved); return true;
  });
  assert.equal(saved.provider, "openai-codex"); assert.equal(saved.model, "gpt-6-luna");
  assert.equal(saved.parameters.reasoningEffort, "medium"); assert.equal(saved.timeoutMs, 300_000);
  assert.equal("adapter" in saved, false);
  await client[Symbol.asyncDispose]();
  await assert.rejects(scope[Symbol.asyncDispose](), /Audit scope acknowledgement failed/);
});

test("the public Services require an explicit credential store and reject other configuration", async () => {
  const credentials = emptyCredentials();
  for (const factory of [Llm.createLlmService, Llm.createChatService]) {
    assert.throws(() => Reflect.apply(factory, undefined, []), TypeError);
    for (const options of [{}, { credentials: {} }, { credentials, model: { id: "gpt-6-luna", thinking: "medium" }, provider: "other" }, { get credentials() { return assert.fail("credential getter must not run"); } }])
      assert.throws(() => Reflect.apply(factory, undefined, [options]), TypeError);
  }
  const { clientFactory } = Llm.createLlmService({ credentials: emptyCredentials(), model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 });
  for (const options of [{ provider: "other" }, { model: "other" }, { reasoning: "high" }, { profile: "conversation" },
    { adapter: {} }, { timeoutMs: 1 }, { audit: () => {} }, { beforeRequest() {} }, null]) {
    assert.throws(() => Reflect.apply(Llm.createLlmService, undefined, [options]), TypeError);
    await assert.rejects(Reflect.apply(clientFactory, undefined, [options]), TypeError);
  }
});
