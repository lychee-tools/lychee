/** Check public contracts and README snippets without writing fixtures into the repo. */
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

type Fixture = { source: string[] | (() => Promise<string[]>); roots: string[] };
const fixtures = new Map<string, Fixture>();
let diagnosticsByGroup: Promise<Map<string, ts.Diagnostic[]>> | undefined;

function compile(files: Map<string, string>, roots: string[] = []): readonly ts.Diagnostic[] {
  const options: ts.CompilerOptions = { noEmit: true, strict: true, types: [],
    target: ts.ScriptTarget.ESNext, lib: ["lib.esnext.d.ts", "lib.dom.d.ts"],
    module: ts.ModuleKind.NodeNext };
  const host = ts.createCompilerHost(options), original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) => files.has(name)
    ? ts.createSourceFile(name, files.get(name)!, version, true) : original(name, version, ...rest);
  return ts.getPreEmitDiagnostics(ts.createProgram([...files.keys(), ...roots], options, host));
}
function assertClean(diagnostics: readonly ts.Diagnostic[]): void {
  assert.equal(diagnostics.length, 0, diagnostics.map(diagnostic =>
    `${diagnostic.file?.fileName ?? "configuration"}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`).join("\n"));
}

// Check the same independent ESM snippets in a single Program: default libraries,
// TypeBox declarations and the package exports are bound and checked only once.
// Route fixture diagnostics to their named test; shared diagnostics fail every group.
async function compileFixtures(): Promise<Map<string, ts.Diagnostic[]>> {
  const files = new Map<string, string>(), owners = new Map<string, string>(), roots: string[] = [];
  const results = new Map<string, ts.Diagnostic[]>();
  for (const [name, fixture] of fixtures) {
    results.set(name, []);
    for (const source of typeof fixture.source === "function" ? await fixture.source() : fixture.source) {
      const path = resolve(import.meta.dirname, `../__contract_${files.size}.ts`);
      files.set(path, source); owners.set(path, name);
    }
    for (const root of fixture.roots) { roots.push(root); owners.set(root, name); }
  }
  for (const diagnostic of compile(files, roots)) {
    const owner = diagnostic.file && owners.get(diagnostic.file.fileName);
    if (owner) results.get(owner)!.push(diagnostic);
    else for (const group of results.values()) group.push(diagnostic);
  }
  return results;
}
function typeTest(name: string, source: Fixture["source"], roots: string[] = []): void {
  fixtures.set(name, { source, roots });
  test(name, async () => {
    const result = await (diagnosticsByGroup ??= compileFixtures());
    assertClean(result.get(name)!);
  });
}

typeTest("Operation inventory is authored separately from native wire declarations", [/* ts-fixture: .. */ `
import { createService, type Operation, type Service, type ServiceDefinition } from '@lychee-tools/contract';
// @ts-expect-error the old constructor is not exported
import { defineService } from '@lychee-tools/contract';
// @ts-expect-error no old scope constructor
import { createServiceScope } from '@lychee-tools/contract';
// @ts-expect-error no old scope type
import type { ServiceScope } from '@lychee-tools/contract';
// @ts-expect-error no old scope options
import type { ServiceScopeOptions } from '@lychee-tools/contract';
// @ts-expect-error acquisition takes the audit scope and source directly
import type { ServiceClientContext } from '@lychee-tools/contract';
// @ts-expect-error factories receive a callable Audit
import type { ServiceContext } from '@lychee-tools/contract';
const op = { description: 'Read one', kind: 'read', inputSchema: { type: 'object' }, outputSchema: { type: 'integer' } } as const satisfies Operation;
type Client = { read(args: object): Promise<number>; [Symbol.asyncDispose](): Promise<void> };
const definition = {
  description: 'One scoped client', audits: {}, operations: { read: op },
  async clientFactory() { return { async read(_args: object) { return 1; }, async [Symbol.asyncDispose]() {} }; },
} satisfies ServiceDefinition<Client>;
const service: Service<Client> = createService(definition);
// @ts-expect-error a Service definition must describe itself
const unnamed: ServiceDefinition<{ [Symbol.asyncDispose](): Promise<void> }> = { audits: {}, async clientFactory() { return { async [Symbol.asyncDispose]() {} }; } };
// @ts-expect-error operation names belong to the client and host registry
const named: Operation = { ...op, name: 'read' };
void service; void unnamed; void named; void defineService; void createServiceScope;
`], [resolve(import.meta.dirname, "operation-types.ts")]);

typeTest("native wire declarations carry opaque parameter documents, not operation policy", [/* ts-fixture: .. */ `
import type { ChatFunctionTool, Operation } from '@lychee-tools/contract';
// @ts-expect-error this package does not export a generation profile
import type { ParametersSchema } from '@lychee-tools/contract';
const tool: ChatFunctionTool = { type: 'function', name: 'inspect', description: 'Inspect a record',
  parameters: { type: 'object', properties: { value: { type: 'string', pattern: '^a' } } } };
const strict: ChatFunctionTool = { ...tool, strict: true };
const loose: ChatFunctionTool = { ...tool, strict: false };
// @ts-expect-error strict is an optional boolean
const invalidStrict: ChatFunctionTool = { ...tool, strict: 'true' };
const archived: Readonly<Record<string, unknown>> = tool.parameters;
// @ts-expect-error a parameter document is an object
const scalar: ChatFunctionTool = { ...tool, parameters: 'schema' };
// @ts-expect-error the wire declaration does not carry invocation policy
const policy: ChatFunctionTool = { ...tool, kind: 'write' };
declare const operation: Operation;
// @ts-expect-error operation metadata is not a wire declaration
const invalid: ChatFunctionTool = operation;
void archived; void scalar; void policy; void invalid;
`]);

typeTest("assistant text declares logprobs only on output; completed items remain structurally replayable", [/* ts-fixture: .. */ `
import type { ChatAuditEntry, ChatError, ChatModel, ChatOutputItem, ChatRequest, ChatResult } from '@lychee-tools/contract';
type ChatContract = [ChatAuditEntry, ChatError, ChatModel, ChatResult];
declare const compatible: ChatContract;
void compatible;
const response: ChatOutputItem = {
  type: 'message', id: 'msg_1', role: 'assistant',
  content: [{ type: 'output_text', text: 'fixture', annotations: [], logprobs: [{ token: 'fixture', logprob: -0.5 }] }],
};
response.content[0].logprobs satisfies readonly unknown[] | undefined;
declare const completedItem: ChatOutputItem;
const replay: ChatRequest = { instructions: 'fixture', input: [response, completedItem], tools: [] };
const fresh: ChatRequest = {
  instructions: 'fixture',
  input: [{
    type: 'message', id: 'msg_2', role: 'assistant',
    content: [{ type: 'output_text', text: 'fixture', annotations: [] }],
  }],
  tools: [],
};
const unsupported: ChatRequest = {
  ...fresh,
  input: [{
    type: 'message', id: 'msg_2', role: 'assistant',
    // @ts-expect-error OutputTextContentParam does not declare response logprobs
    content: [{ type: 'output_text', text: 'fixture', logprobs: [] }],
  }],
};
`]);

typeTest("chat audit entry is minimal and requires errors only for failed, refused or incomplete responses", [`
import type { ChatAuditEntry } from '@lychee-tools/contract';
// @ts-expect-error per-call usage belongs to an adapter
import type { TokenUsage } from '@lychee-tools/contract';
// @ts-expect-error token metering is not part of the contract
import { tokenUsageSchema, tokenMetrics, checkChatTokenUsage } from '@lychee-tools/contract';
const request: ChatAuditEntry = { event: 'chat.request', payload: { callId: 'one' } };
const cancelled: ChatAuditEntry = { event: 'chat.response', payload: { callId: 'one', status: 'cancelled' } };
const completed: ChatAuditEntry = { event: 'chat.response', payload: { callId: 'one', status: 'completed' } };
const failed: ChatAuditEntry = { event: 'chat.response', payload: { callId: 'one', status: 'failed', error: { code: 'ERROR', message: 'Failure' } } };
// @ts-expect-error missing failure error
const missing: ChatAuditEntry = { event: 'chat.response', payload: { callId: 'one', status: 'refused' } };
// @ts-expect-error cancellation carries no error
const extra: ChatAuditEntry = { event: 'chat.response', payload: { callId: 'one', status: 'cancelled', error: { code: 'ERROR', message: 'Failure' } } };
// @ts-expect-error the base request declares no model field
const extended: ChatAuditEntry = { event: 'chat.request', payload: { callId: 'one', model: 'example' } };
void request; void cancelled; void completed; void failed; void missing; void extra; void extended;
`]);

typeTest("Service audit declarations drive the producer and reducer types", [], [resolve(import.meta.dirname, "audit-types.ts")]);

test("createService captures the raw factory without mutating the definition or exposing the factory", async () => {
  const { createService, isService } = await import("@lychee-tools/contract");
  const audits = { closed: { description: "Client closed." } } as const;
  let calls = 0;
  const definition = Object.freeze({
    description: "A scoped client.", audits,
    async clientFactory() { calls++; return {}; },
  });
  const original = Object.getOwnPropertyDescriptors(definition);
  const service = createService(definition);
  const spread = { ...service };
  assert.equal(calls, 0);
  assert.deepEqual(Object.getOwnPropertyDescriptors(definition), original);
  assert.notEqual(service, definition);
  assert.notEqual(service.createClient, definition.clientFactory);
  assert.equal(Object.getOwnPropertyDescriptor(service, "clientFactory"), undefined);
  assert.equal("clientFactory" in service, false);
  assert.equal("clientFactory" in spread, false);
  assert.equal(spread.createClient, service.createClient);
  assert.ok(isService(service));
  assert.ok(!isService(definition));
  assert.ok(!isService(spread));
  assert.equal(service.audits, audits);
  assert.equal(Object.isFrozen(audits), false);
  assert.throws(() => Reflect.apply(createService, undefined, [service]), {
    name: "TypeError", message: "Pass a Service definition, not an executable Service, to createService.",
  });
  assert.throws(() => Reflect.apply(createService, undefined, [spread]), /reserves createClient/);
});

test("createService rejects invalid factory descriptors and reserved raw createClient members", async () => {
  const { createService } = await import("@lychee-tools/contract");
  const trap = () => assert.fail("a raw accessor or factory was invoked");
  const metadata = { description: "Raw input.", audits: {} };
  for (const definition of [
    metadata,
    { ...metadata, get clientFactory() { return trap(); } },
    { ...metadata, clientFactory: 42 },
    Object.defineProperty({ ...metadata }, "clientFactory", { value: trap }),
    Object.assign(Object.create({ clientFactory: trap }), metadata),
  ]) {
    assert.throws(() => Reflect.apply(createService, undefined, [definition]), {
      name: "TypeError", message: "A Service definition requires an own enumerable clientFactory function.",
    });
  }
  for (const definition of [
    { ...metadata, createClient: trap },
    { ...metadata, clientFactory: trap, get createClient() { return trap(); } },
    Object.defineProperty({ ...metadata, clientFactory: trap }, "createClient", { value: undefined }),
  ]) {
    assert.throws(() => Reflect.apply(createService, undefined, [definition]), {
      name: "TypeError", message: "A Service definition reserves createClient for the managed Service; supply clientFactory instead.",
    });
  }
});

typeTest("Service contract README snippets typecheck independently against the public entry", async () => {
  const markdown = await readFile(resolve(import.meta.dirname, "../README.md"), "utf8");
  const snippets = [...markdown.matchAll(/```ts\n([\s\S]*?)\n```/g)].map(([, source]) => source);
  assert.ok(snippets.some(source => source.includes("await using scope")));
  return snippets;
});

test("Service contract single entry stays browser-safe and exports only runtime contract helpers", async () => {
  const directory = resolve(import.meta.dirname, "..");
  const files = (await readdir(directory)).filter(name => name.endsWith(".ts"));
  for (const name of files) {
    const source = await readFile(resolve(directory, name), "utf8");
    const ast = ts.createSourceFile(name, source, ts.ScriptTarget.ESNext, true);
    for (const statement of ast.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      const specifier = statement.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier)) continue;
      const isType = ts.isImportDeclaration(statement) ? statement.importClause?.isTypeOnly : statement.isTypeOnly;
      if (specifier.text.startsWith("./")) {
        assert.match(specifier.text, /^\.\/[\w-]+\.js$/, `${name}: portable local specifier`);
        if (!isType) assert.ok(["./service.js", "./audit-scope.js", "./chat.js"].includes(specifier.text), `${name}: local runtime edge`);
      } else {
        assert.fail(`${name}: unexpected dependency ${specifier.text}`);
      }
    }
    assert.doesNotMatch(source, /\b(?:process|Buffer|fetch|require)\b/, `${name}: server/network dependency`);
  }
  const root = await import("@lychee-tools/contract");
  assert.deepEqual(Object.keys(root).sort(), ["chatParameterLimits", "createAuditScope", "createService", "isService"]);
  assert.deepEqual(root.chatParameterLimits, { bytes: 1_000_000, depth: 128, nodes: 100_000 });
  assert.ok(Object.isFrozen(root.chatParameterLimits));
  const manifest = JSON.parse(await readFile(resolve(directory, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest.exports), ["."]);
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}), []);
  assert.deepEqual(Object.keys(manifest.peerDependencies ?? {}), []);
  assert.equal(fileURLToPath(import.meta.resolve("@lychee-tools/contract")), resolve(directory, "dist/index.js"));
  const imports = new Map(files.map((name, index) => [resolve(directory, `__portable_${index}.ts`), `import './${name.replace(/\.ts$/, ".js")}';`]));
  assertClean(compile(imports));
});
