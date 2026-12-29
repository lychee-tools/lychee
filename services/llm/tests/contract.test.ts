import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import ts from "typescript";

function typecheck(code: string | string[]) {
  const files = new Map((Array.isArray(code) ? code : [code]).map((text, index) => [resolve(import.meta.dirname, `../__contract_typecheck_${index}.ts`), text]));
  const options: ts.CompilerOptions = { noEmit: true, strict: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, esModuleInterop: true };
  const host = ts.createCompilerHost(options), original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) => files.has(name) ? ts.createSourceFile(name, files.get(name)!, version, true) : original(name, version, ...rest);
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([...files.keys()], options, host));
  assert.equal(diagnostics.length, 0, diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"));
}

test("single-request token and search usage types are explicit and exclude former aliases", () => {
  typecheck(/* ts-fixture: .. */ `
import { createLlmService, type CredentialStore } from './index.ts';
declare const credentials: CredentialStore;
import type { LlmTokenUsage, LlmWebSearchUsage, LlmResponseRecord } from './index.ts';
// @ts-expect-error replaced, not a compatibility alias
import type { LlmUsage } from './index.ts';
const tokens: LlmTokenUsage = { inputTokens: 10, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 0, reasoningTokens: 3 };
const search: LlmWebSearchUsage = { searchCalls: 2, complete: false };
const unknownBreakdown: LlmTokenUsage = { inputTokens: 1, outputTokens: 0 };
// @ts-expect-error base counts are required when a token report exists
const missing: LlmTokenUsage = { inputTokens: 1 };
// @ts-expect-error totals are derived by callers
const total: LlmTokenUsage = { ...tokens, totalTokens: 14 };
// @ts-expect-error cache fields use the public read/write names
const oldCache: LlmTokenUsage = { ...tokens, cachedInputTokens: 2 };
// @ts-expect-error one request reports completeness, not a cross-request counter
const aggregate: LlmWebSearchUsage = { searchCalls: 2, incompleteRequests: 1 };
declare const record: LlmResponseRecord;
record.metadata.tokenUsage?.reasoningTokens satisfies number | undefined;
record.metadata.webSearchUsage?.complete satisfies boolean | undefined;
// @ts-expect-error old metadata name is removed
record.metadata.usage;
import { createAuditScope, createClient } from '@lychee-tools/contract';
await using scope = createAuditScope({ async record(source, { event, payload }) {
  source satisfies string;
  if (event !== 'llm.response') return;
  const record = payload as LlmResponseRecord;
  const tokenUsage = record.metadata.tokenUsage;
  if (tokenUsage) tokenUsage.inputTokens satisfies number;
  record.metadata.webSearchUsage?.searchCalls satisfies number | undefined;
} });
await using client = await createClient({ service: createLlmService({ credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: 'llm' });
const result = await client.search({ query: 'fixture', outputSchema: { type: 'object' } });
// @ts-expect-error usage is audit-only, not a business result field
result.tokenUsage;
// @ts-expect-error search usage is audit-only too
result.webSearchUsage;
void search; void unknownBreakdown;
`);
});

test("public request/response types stay neutral and require explicit narrowing and business validation", () => {
  typecheck(/* ts-fixture: .. */ `
import { createLlmService } from "./index.ts";
import * as Llm from "./index.ts";
import { createAuditScope, createClient, type Service } from '@lychee-tools/contract';
import type { JsonSchema, LlmClient, LlmPdfInput, LlmGenerateRequest, LlmGenerateResponse, LlmSearchRequest, LlmSearchResponse, LlmRequestRecord, LlmResponseRecord } from "./index.ts";
// @ts-expect-error Old generation names have been replaced, not kept as aliases.
import type { LlmRequest, LlmResponse, LlmOutcome } from "./index.ts";
// @ts-expect-error The former replaceable adapter contract is absent.
import type { LlmAdapter } from "./index.ts";
// @ts-expect-error Transport replies are internal implementation details.
import type { PiReply } from "./index.ts";
// @ts-expect-error Prepared transport requests are internal implementation details.
import type { PreparedRequest } from "./index.ts";
// @ts-expect-error Concrete SDK preparation remains an implementation detail.
import type { PreparedChat } from "./index.ts";
import { Type } from "typebox";
const schema: JsonSchema = Type.Object({ category: Type.String() }, { additionalProperties: false });
const request: LlmGenerateRequest = { instructions: "Classify.", input: "material", outputSchema: schema };
const pdf: LlmPdfInput = { filename: "receipt.pdf", dataBase64: "JVBERi0=" };
const pdfRequest: LlmGenerateRequest = { ...request, input: pdf };
declare const client: LlmClient;
await client.generate(pdfRequest);
const searchRequest: LlmSearchRequest = { query: "product", outputSchema: schema };
const search: LlmSearchResponse = await client.search(searchRequest);
// @ts-expect-error Search requires a schema, not just free text.
client.search("product");
// @ts-expect-error Search requires outputSchema.
client.search({ query: "product" });
if (search.status === "completed") {
  search.sources[0].url;
  // @ts-expect-error Search output still needs business validation.
  search.output.category;
} else {
  search.error.code;
  // @ts-expect-error Partial sources are audit material, not a successful search result.
  search.sources;
}
if (typeof pdfRequest.input === "string") pdfRequest.input.toUpperCase();
else { pdfRequest.input.filename; pdfRequest.input.dataBase64; }
// @ts-expect-error A request accepts one PDF, not an array of attachments.
const multipleFiles: LlmGenerateRequest = { ...request, input: [pdf] };
// @ts-expect-error Text and PDF are alternatives, not separate request fields.
const separateFiles: LlmGenerateRequest = { ...request, files: [pdf] };
// @ts-expect-error The caller supplies file contents rather than a filesystem path.
const pathInput: LlmGenerateRequest = { ...request, input: { path: "/tmp/receipt.pdf" } };
// @ts-expect-error PDF input contains only a filename and Base64 data.
const taggedPdf: LlmPdfInput = { ...pdf, mimeType: "application/pdf" };
declare const credentials: Llm.CredentialStore;
// @ts-expect-error credentials, model and timeoutMs are required
createLlmService();
// @ts-expect-error model is required even with credentials and timeout.
createLlmService({ credentials, timeoutMs: 300_000 });
// @ts-expect-error the host must set the deadline.
createLlmService({ credentials, model: { id: "gpt-6-luna", thinking: "medium" } });
const service = createLlmService({ credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 });
service satisfies Service<LlmClient, typeof service.audits>;
await using scope = createAuditScope({ record: async () => {} });
await using neutral: LlmClient = await createClient({ service, scope, source: 'llm' });
neutral.generate(request) satisfies Promise<LlmGenerateResponse>;
neutral.search(searchRequest) satisfies Promise<LlmSearchResponse>;
// @ts-expect-error The old Service-level acquisition method was removed.
service.createClient(async () => {});
// @ts-expect-error Managed client creation requires a scope.
createClient({ service, source: 'llm' });
// @ts-expect-error Managed client creation requires a source.
createClient({ service, scope });
// @ts-expect-error Author callbacks are callable, not options objects.
service.clientFactory({ audit: async () => {} });
// @ts-expect-error A bare callback lacks the audit signal.
service.clientFactory(async () => {});
// @ts-expect-error The chat profile cannot be set on the auxiliary Service.
createLlmService({ credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000, profile: "conversation" });
// @ts-expect-error Profile is a fixed server use, not a model or arbitrary route.
createLlmService({ credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000, profile: "gpt-6.1-terra" });
await using audited: LlmClient = await service.clientFactory(scope.createAudit('llm-raw'));
// @ts-expect-error Backend-specific constructors are not public.
Llm.PiClient;
// @ts-expect-error Internal preflight/transport exceptions are not public.
Llm.LlmCallError;
// @ts-expect-error Caller cannot select a provider.
createLlmService({ credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000, provider: "other" });
// @ts-expect-error Select a model with an id and thinking level.
createLlmService({ credentials, model: "other", timeoutMs: 300_000 });
// @ts-expect-error Thinking levels use the pi-ai vocabulary.
createLlmService({ credentials, model: { id: "test", thinking: "extreme" }, timeoutMs: 300_000 });
// @ts-expect-error Caller cannot select reasoning effort.
createLlmService({ credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000, reasoning: "high" });
// @ts-expect-error Caller cannot supply a transport.
createLlmService({ credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000, adapter: {} });
// @ts-expect-error Former two-argument composition is not supported.
service.clientFactory(scope.createAudit('llm'), { audit: undefined });
const response: LlmGenerateResponse = await client.generate(request);
// @ts-expect-error Generation has no native search sources.
response.sources;
// @ts-expect-error There are no caller cancellation options.
await client.generate(request, { signal: new AbortController().signal });
// @ts-expect-error The deadline is set at Service creation, not per request.
await client.generate({ ...request, timeoutMs: 300_000 });
// @ts-expect-error No public default/override timeout constant.
Llm.defaultTimeoutMs;
if (response.status === "completed") {
  // @ts-expect-error JSON schema validation is not a static assertion of a job's business type.
  response.output.category;
} else {
  response.error.code;
  // @ts-expect-error Failed and partial results are not executable output.
  response.output;
}
// @ts-expect-error Observability data lives only in audit records.
response.usage;
// @ts-expect-error Duration is not part of the business result.
response.elapsedMs;
// @ts-expect-error Metadata is not nested in the business result either.
response.metadata;
// @ts-expect-error Provider response IDs are audit information.
response.responseId;
// @ts-expect-error Selected provider is audit information.
response.provider;
// @ts-expect-error Selected model is audit information.
response.model;
// @ts-expect-error Invocation IDs are audit-only.
response.callId;
declare const record: LlmResponseRecord;
record.metadata.elapsedMs;
record.metadata.tokenUsage?.inputTokens;
record.metadata.responseId;
record.metadata.provider;
record.metadata.model;
record.callId;
declare const sent: LlmRequestRecord;
if (sent.operation === "search") { sent.request.query; sent.request.outputSchema; }
else { sent.request.instructions; sent.request.input; }
// @ts-expect-error retired direct chat cannot appear in the auxiliary audit contract
const retired: LlmRequestRecord["operation"] = "chat";
if (record.operation === "search" && record.response.status === "completed") record.response.sources;
// @ts-expect-error The audit protocol has no adapter selection/identity field.
sent.adapter;
// @ts-expect-error AuditCallback metrics are grouped under metadata.
record.usage;
// @ts-expect-error AuditCallback duration is grouped under metadata.
record.elapsedMs;
// @ts-expect-error Arbitrary object material must be serialized to text; only the explicit PDF shape is accepted.
const badInput: LlmGenerateRequest = { ...request, input: { text: "data" } };
// @ts-expect-error A Pi Tool is not part of the business request.
const badTool: LlmGenerateRequest = { ...request, tool: { name: "return_result" } };
// @ts-expect-error Model selection belongs to the host, not a call.
const badModel: LlmGenerateRequest = { ...request, model: "model" };
`);
});

test("native Chat Service exposes the shared Open Responses subset without the auxiliary or retired chat surfaces", () => {
  typecheck(/* ts-fixture: .. */ `
import type { ChatInputItem, ChatFunctionTool } from "@lychee-tools/contract";
import { createChatService, createLlmService, type ChatRequest, type CredentialStore, type LlmChatAuditEntry } from "./index.ts";
import { createAuditScope, createClient, type AuditCallback, type AuditEntryOf, type ChatAuditEntry } from "@lychee-tools/contract";
type Definition = ReturnType<typeof createChatService>;
type Declared = AuditEntryOf<Definition['audits']>;
declare const entry: Declared;
entry satisfies ChatAuditEntry;
entry satisfies LlmChatAuditEntry;
declare const callback: Parameters<Definition['clientFactory']>[0];
callback satisfies AuditCallback<Declared>;
callback.signal satisfies AbortSignal;
// @ts-expect-error The scope signal is read-only.
callback.signal = new AbortController().signal;
// @ts-expect-error The author callback accepts only declared events and payloads.
callback({ event: 'chat.unknown' });
declare const stream: Parameters<Definition['summarizeAudit']>[0];
stream satisfies AsyncIterable<Declared>;
// @ts-expect-error failures require a safe error
const withoutError: Declared = { event: 'chat.response', payload: { callId: 'one', elapsedMs: 1, status: 'failed' } };
// @ts-expect-error cancellation does not carry an error
const cancelError: Declared = { event: 'chat.response', payload: { callId: 'one', elapsedMs: 1, status: 'cancelled', error: { code: 'TRANSPORT', message: 'error' } } };
void withoutError; void cancelError;
declare const credentials: CredentialStore;
// @ts-expect-error credentials, model and timeoutMs are required
createChatService();
// @ts-expect-error model is required even with credentials and timeout.
createChatService({ credentials, timeoutMs: 300_000 });
// @ts-expect-error the host must set the deadline.
createChatService({ credentials, model: { id: "gpt-6.1-terra", thinking: "high" } });
declare const input: readonly ChatInputItem[];
declare const tools: readonly ChatFunctionTool[];
const request: ChatRequest = { instructions: "policy", input, tools, signal: new AbortController().signal };
// @ts-expect-error Model selection belongs to the host, not a chat request.
const withModel: ChatRequest = { ...request, model: "other" };
// @ts-expect-error The deadline is set at Service creation, not per request.
const withTimeout: ChatRequest = { ...request, timeoutMs: 300_000 };
const service = createChatService({ credentials, model: { id: "gpt-6.1-terra", thinking: "high" }, timeoutMs: 300_000 });
// @ts-expect-error The old Service-level acquisition method was removed.
service.createClient(async () => {});
// @ts-expect-error A bare callback lacks the audit signal.
service.clientFactory(async () => {});
await using scope = createAuditScope({ async record(source, envelope) {
  source satisfies string;
  const entry = envelope as LlmChatAuditEntry;
  if (entry.event === "chat.request") entry.payload.toolsSha256 satisfies string;
  // @ts-expect-error no published request or output bodies
  entry.payload.request;
} });
await using chat = await createClient({ service, scope, source: 'chat' });
const call = chat.chat(request);
call satisfies Promise<import('./index.ts').ChatResult>;
const result = await call;
if (result.status === "completed") for (const item of result.output) {
  if (item.type === "message") item.content[0].type satisfies "output_text";
  if (item.type === "function_call") {
    item.call_id satisfies string;
    item.id satisfies string | undefined;
    item.arguments satisfies string;
    // @ts-expect-error wire fields use Open Responses names
    item.callId;
  }
  if (item.type === "reasoning") {
    item.encrypted_content satisfies string | null | undefined;
    // @ts-expect-error provider-specific reasoning status is not part of the shared contract
    item.status;
  }
}
// @ts-expect-error function outputs are serialized strings in this profile
const parts: ChatInputItem = { type: "function_call_output", call_id: "call_1", output: [] };
const nonStrict: ChatFunctionTool = { ...tools[0], strict: false };
const { type, name, description, parameters } = tools[0];
const unspecified: ChatFunctionTool = { type, name, description, parameters };
// @ts-expect-error strict accepts only boolean values when specified
const malformedStrict: ChatFunctionTool = { ...tools[0], strict: "false" };
// @ts-expect-error auxiliary calls use the separately defined LLM Service
chat.generate;
// @ts-expect-error old transcript is not a request
chat.chat({ messages: [], tools: [] });
// @ts-expect-error auxiliary Service clients do not expose chat
(await createClient({ service: createLlmService({ credentials, model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }), scope, source: 'llm' })).chat;
// @ts-expect-error removed protocol type
import type { LlmChatRequest } from "./index.ts";
`);
});

test("audit hooks and reducers infer retained JSON without narrowing the programmatic LLM API", () => {
  typecheck(/* ts-fixture: .. */ `
import { Compile } from 'typebox/compile';
import { Type } from 'typebox';
import type { JsonSchemaObject } from '@lychee-tools/contract';
const compile = <S extends JsonSchemaObject>(schema: S) => Compile(Type.Unsafe<SchemaValue<S>>(schema));
import { generateRequestRecordSchema, searchRequestRecordSchema, generateResponseRecordSchema, searchResponseRecordSchema } from './contracts.ts';
import { createLlmService, type JsonObject, type JsonSchema, type JsonValue, type LlmPdfInput,
  type LlmGenerateRequest, type LlmSearchRequest, type LlmGenerateResponse, type LlmSearchResponse,
  type LlmGenerateRequestRecord, type LlmSearchRequestRecord, type LlmGenerateResponseRecord, type LlmSearchResponseRecord,
  type LlmRequestRecord, type LlmResponseRecord, type LlmError } from './index.ts';
import type { AuditCallback, AuditEntryOf, SchemaValue } from '@lychee-tools/contract';
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
declare const operations: ReturnType<typeof createLlmService>['operations'];
const { generate: { inputSchema: generateRequestSchema, outputSchema: generateResponseSchema },
  search: { inputSchema: searchRequestSchema, outputSchema: searchResponseSchema } } = operations;
const input: Equal<SchemaValue<typeof generateRequestSchema>['outputSchema'], Record<string, JsonValue>> = true;
const searchInput: Equal<SchemaValue<typeof searchRequestSchema>['outputSchema'], Record<string, JsonValue>> = true;
const wireOutput: Equal<Extract<SchemaValue<typeof generateResponseSchema>, { status: 'completed' }>['output'], JsonValue> = true;
const wireSearch: Equal<Extract<SchemaValue<typeof searchResponseSchema>, { status: 'completed' }>['output'], JsonValue> = true;
const apiSchema: Equal<LlmGenerateRequest['outputSchema'], JsonSchema> = true;
const apiSearchSchema: Equal<LlmSearchRequest['outputSchema'], JsonSchema> = true;
const apiInput: Equal<LlmGenerateRequest['input'], string | LlmPdfInput> = true;
const output: Equal<Extract<LlmGenerateResponse, { status: 'completed' }>['output'], unknown> = true;
const searchOutput: Equal<Extract<LlmSearchResponse, { status: 'completed' }>['output'], unknown> = true;
const sources: Equal<Extract<LlmSearchResponse, { status: 'completed' }>['sources'], {title: string; url: string}[]> = true;
const error: Equal<Extract<LlmGenerateResponse, { status: 'failed' | 'refused' | 'incomplete' }>['error'], LlmError> = true;
const requestBranch: Equal<Extract<LlmRequestRecord, {operation: 'generate'}>, LlmGenerateRequestRecord> = true;
const searchBranch: Equal<Extract<LlmRequestRecord, {operation: 'search'}>, LlmSearchRequestRecord> = true;
const responseBranch: Equal<Extract<LlmResponseRecord, {operation: 'generate'}>, LlmGenerateResponseRecord> = true;
const searchResponseBranch: Equal<Extract<LlmResponseRecord, {operation: 'search'}>, LlmSearchResponseRecord> = true;
const hookInput: Equal<LlmGenerateRequestRecord, SchemaValue<typeof generateRequestRecordSchema>> = true;
const hookSearchInput: Equal<LlmSearchRequestRecord, SchemaValue<typeof searchRequestRecordSchema>> = true;
const hookOutput: Equal<LlmGenerateResponseRecord, SchemaValue<typeof generateResponseRecordSchema>> = true;
const hookSearchOutput: Equal<LlmSearchResponseRecord, SchemaValue<typeof searchResponseRecordSchema>> = true;
type Definition = ReturnType<typeof createLlmService>;
type Declared = AuditEntryOf<Definition['audits']>;
type Callback = Parameters<Definition['clientFactory']>[0];
const callback: Equal<Callback, AuditCallback<Declared>> = true;
declare const audit: Callback;
audit.signal satisfies AbortSignal;
// @ts-expect-error The LLM audit callback cannot be rebound to another signal.
audit.signal = new AbortController().signal;
// @ts-expect-error Declared LLM event requires its complete payload.
audit({ event: 'llm.request', payload: { callId: 'fixture' } });
const reducer: Equal<Parameters<Definition['summarizeAudit']>[0], AsyncIterable<Declared>> = true;
declare const incoming: unknown;
if (compile(generateRequestRecordSchema).Check(incoming)) {
  incoming.request.outputSchema satisfies JsonObject;
  // @ts-expect-error archival JSON does not establish valid draft-07 keyword types
  incoming.request.outputSchema.type satisfies JsonSchema['type'];
}
if (compile(searchRequestRecordSchema).Check(incoming)) incoming.request.outputSchema satisfies JsonObject;
if (compile(generateResponseRecordSchema).Check(incoming) && incoming.response.status === 'completed') incoming.response.output satisfies JsonValue;
if (compile(searchResponseRecordSchema).Check(incoming) && incoming.response.status === 'completed') incoming.response.output satisfies JsonValue;
const stillUnknown: LlmGenerateResponse = { status: 'completed', output: new Date() };
const stillUnknownSearch: LlmSearchResponse = { status: 'completed', output: undefined, sources: [] };
// @ts-expect-error retained parameters only contain JSON
const hookBag: LlmGenerateRequestRecord['parameters'] = { boundary: undefined };
// @ts-expect-error retained diagnostics only contain JSON
const hookDiagnostics: LlmSearchResponseRecord['diagnostics'] = { boundary: new Date() };
// @ts-expect-error search wire success still requires sources
const missingSources: SchemaValue<typeof searchResponseSchema> = {status: 'completed', output: null};
void input; void searchInput; void wireOutput; void wireSearch; void apiSchema; void apiSearchSchema; void apiInput;
void output; void searchOutput; void sources; void error; void requestBranch; void searchBranch; void responseBranch;
void searchResponseBranch; void hookInput; void hookSearchInput; void hookOutput; void hookSearchOutput;
void stillUnknown; void stillUnknownSearch; void hookBag; void hookDiagnostics; void missingSources; void callback; void reducer;
`);
});

test("fixed Pi execution has no alternative adapter construction or job, ledger or storage dependency", async () => {
  const root = resolve(import.meta.dirname, "..");
  async function inspect(dir: string) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.name === "tests") continue;
      const path = join(dir, item.name);
      if (item.isDirectory()) { await inspect(path); continue; }
      if (!path.endsWith(".ts")) continue;
      const source = await readFile(path, "utf8");
      const uncoupled = source.replace(/^import type \{ (?:AuditCallback|AuditEntry) \} from "(?:\.\.\/){1,2}runner\/index\.ts";$/gm, "");
      assert.doesNotMatch(uncoupled, /(?:from\s*|import\s*\()\s*["'][^"']*(?:jobs\/|automations\/|ledger\/|storage\/|runner\/)/);
      assert.doesNotMatch(source, /process\.env|\bhomedir\b|node:fs|proper-lockfile|PI_CODING_AGENT_DIR/, path);
      if (!path.includes("/pi/")) assert.doesNotMatch(source, /(?:from\s*|import\s*\()\s*["']@earendil-works\//);
    }
  }
  await inspect(root);
  const source = ts.createSourceFile("client.ts", await readFile(join(root, "client.ts"), "utf8"), ts.ScriptTarget.Latest, true);
  const constructor = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "createLlmClient");
  assert.ok(constructor && ts.isFunctionDeclaration(constructor));
  assert.deepEqual(constructor.parameters.map(parameter => parameter.name.getText(source)), ["credentials", "settings", "timeoutMs", "options"]);
  assert.match(source.text, /new PiClient\(credentials, settings, observe\)/);
  assert.doesNotMatch(source.text, /LlmAdapter|prepareChat\?/);
  const declarations = await readFile(join(root, "pi/types.ts"), "utf8");
  assert.doesNotMatch(declarations, /interface\s+\w*Adapter|prepareChat\?/);
});
