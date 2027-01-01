import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, relative, dirname } from "node:path";
import test from "node:test";
import ts from "typescript";
import * as Runner from "../index.ts";

const root = resolve(import.meta.dirname, "..");
function typecheck(files: Record<string, string>): void {
  const options: ts.CompilerOptions = { noEmit: true, strict: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, esModuleInterop: true };
  const host = ts.createCompilerHost(options), original = host.getSourceFile.bind(host), exists = host.fileExists.bind(host), read = host.readFile.bind(host);
  const virtual = Object.fromEntries(Object.entries(files).map(([name, code]) => [resolve(root, name), code]));
  host.fileExists = name => Object.hasOwn(virtual, name) || exists(name);
  host.readFile = name => virtual[name] ?? read(name);
  host.getSourceFile = (name, version, ...rest) => Object.hasOwn(virtual, name) ? ts.createSourceFile(name, virtual[name], version, true) : original(name, version, ...rest);
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram(Object.keys(virtual), options, host));
  assert.equal(diagnostics.length, 0, ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: name => name, getCurrentDirectory: () => root, getNewLine: () => "\n",
  }));
}

test("Service clients have optional, signature-checked async disposal and preserve concrete business methods", () => {
  typecheck({
    "__disposable_service__.ts": `
import { createAuditScope, createClient, type AuditCallback, type Service } from '@lychee-tools/contract';
const service = {
  async read(input: { receiptId: string }): Promise<{ receiptId: string; total: number }> {
    return { receiptId: input.receiptId, total: 100 };
  },
  async [Symbol.asyncDispose](): Promise<void> {},
};
const definition = { description: 'Synthetic', audits: {}, async clientFactory(_audit: AuditCallback<never>) { return service; } } satisfies Service<typeof service>;
await using scope = createAuditScope({ record: async () => {} });
await using client = await createClient({ service: definition, scope, source: 'synthetic' });
const result = client.read({ receiptId: 'fixture' });
result satisfies Promise<{ receiptId: string; total: number }>;
const optional: Service<{ read: typeof service.read }> = { description: 'Optional', audits: {}, async clientFactory() { return { read: service.read }; } };
const raw = await optional.clientFactory(scope.createAudit('raw'));
raw[Symbol.asyncDispose]?.() satisfies PromiseLike<void> | undefined;
// @ts-expect-error synchronous disposal does not satisfy AsyncDisposable
const sync: Service<object> = { description: 'Bad', audits: {}, async clientFactory() { return { [Symbol.asyncDispose](): void {} }; } };
// @ts-expect-error an asynchronous non-void result does not satisfy AsyncDisposable
const badResult: Service<object> = { description: 'Bad', audits: {}, async clientFactory() { return { async [Symbol.asyncDispose](): Promise<number> { return 1; } }; } };
void result; void optional; void sync; void badResult;
`,
  });
});

test("public JobSummary latestResult accepts only Job results or null without owner narrowing", () => {
  typecheck({
    "__job_summary__.ts": `
import type { JobRunner, JobRunResult, JobSummary, RunFailure } from './index.ts';
import type { ConversationRunResult } from './index.ts';
import type { SchemaValue } from '@lychee-tools/contract';
import type { jobSummarySchema } from './job/result-schema.ts';
import type { jobRunResultSchema } from './job/result-schema.ts';
import type { conversationRunResultSchema } from './conversation/results.ts';
declare const jobSchemaResult: SchemaValue<typeof jobRunResultSchema>;
declare const conversationSchemaResult: SchemaValue<typeof conversationRunResultSchema>;
declare const jobPublicResult: JobRunResult;
declare const conversationPublicResult: ConversationRunResult;
jobSchemaResult satisfies JobRunResult;
jobPublicResult satisfies SchemaValue<typeof jobRunResultSchema>;
conversationSchemaResult satisfies ConversationRunResult;
conversationPublicResult satisfies SchemaValue<typeof conversationRunResultSchema>;
type SchemaSummary = SchemaValue<typeof jobSummarySchema>;
declare const schemaSummary: SchemaSummary;
declare const summary: JobSummary;
schemaSummary satisfies JobSummary;
summary satisfies SchemaSummary;
declare const completed: Extract<JobRunResult, { status: 'completed' }>;
declare const failed: Extract<JobRunResult, { status: 'failed' }>;
completed satisfies JobRunResult; failed satisfies JobRunResult;
const accepted: JobSummary[] = [
  { ...summary, latestResult: completed },
  { ...summary, latestResult: failed },
  { ...summary, latestResult: null },
];
declare const turn: Pick<ConversationRunResult, 'type' | 'startedAt' | 'endedAt' | 'conversationId' | 'turnSequence' | 'summary'>;
const conversationCompleted: ConversationRunResult = { ...turn, status: 'completed' };
const conversationFailed: ConversationRunResult = { ...turn, status: 'failed', errorCode: 'MODEL_FAILED', errorMessage: 'Synthetic' };
const conversationStopped: ConversationRunResult = { ...turn, status: 'stopped' };
// @ts-expect-error Conversation completed results cannot be a Job's latest result
const wrongCompleted: JobSummary = { ...summary, latestResult: conversationCompleted };
// @ts-expect-error Conversation failed results cannot be a Job's latest result
const wrongFailed: JobSummary = { ...summary, latestResult: conversationFailed };
// @ts-expect-error Conversation stopped results cannot be a Job's latest result
const wrongStopped: JobSummary = { ...summary, latestResult: conversationStopped };
declare const runner: JobRunner;
for (const job of await runner.listJobs()) {
  const latest = job.latestResult;
  if (latest !== null) {
    latest satisfies JobRunResult;
    latest.jobId satisfies string; latest.runId satisfies string;
    // @ts-expect-error Web level counts/filtering do not become Runner result fields
    latest.attention;
    latest.status satisfies 'completed' | 'failed';
    if (latest.status === 'failed') latest satisfies RunFailure;
    // @ts-expect-error a Job result has no Conversation identity
    latest.conversationId;
  }
}
void accepted; void wrongCompleted; void wrongFailed; void wrongStopped;
`,
  });
});

test("typed factories preserve ordinary message services, concrete methods and strict dependency variance", () => {
  typecheck({ "__typed_di__.ts": `
import { createJobRunner } from './index.ts';
import type { Job, JobRunner, Logger } from './index.ts';
import type { AuditCallback } from '@lychee-tools/contract';
import { createMessageBus, createMessageBufferService } from './tests/fixtures/messages.ts';
const core = { recordDirectory: '/private/history' };
const bus = createMessageBus({ messageTypes: ['changed'], handler() {} });
const mail = { gmail: { description: "Synthetic scoped Service", audits: { 'mail.search': { description: 'Searched by query.', payloadSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } } as const, clientFactory: async (audit: AuditCallback) => ({
  async search(input: { query: string }): Promise<{ subject: string }[]> { await audit({ event: 'mail.search', payload: { query: input.query } }); return []; },
  async [Symbol.asyncDispose](): Promise<void> {},
}) } };
const definitions = { ...mail, messageBuffer: createMessageBufferService(bus) };
type Services = { gmail: Awaited<ReturnType<typeof mail.gmail.clientFactory>>; messageBuffer: import('./tests/fixtures/messages.ts').MessageBuffer<'changed'> };
const runner = createJobRunner({ ...core, services: definitions });
runner satisfies JobRunner<typeof definitions>;
await runner.run({ jobId: 'typed', async execute({ gmail, messageBuffer }, log) {
  const result = await gmail.search({ query: 'hello' }); result satisfies { subject: string }[];
  // @ts-expect-error concrete request survives inference
  await gmail.search({ query: 1 });
  // @ts-expect-error concrete result survives inference
  const wrong: number = result[0].subject;
  // @ts-expect-error the ordinary message service preserves its own union
  await messageBuffer.add('other');
  // @ts-expect-error ordinary Jobs cannot write audit or lifecycle envelopes
  await log.audit('job.end');
  void wrong;
} });
const config = { query: 'closed-over configuration' };
type ConfiguredJob = Job<Services> & { config: typeof config; title: string };
const configured: ConfiguredJob = { jobId: 'configured', config, title: 'metadata', async execute(services, logger) {
  // @ts-expect-error Job execution has no instance receiver
  this.config;
  const refs = await services.gmail.search({ query: config.query }); refs satisfies { subject: string }[];
  // @ts-expect-error concrete service parameters survive metadata extension
  await services.gmail.search({ query: 1 });
  await logger.info('configuration through closure');
} };
await runner.run(configured);
const structural = { jobId: 'structural', config, get extra() { return Symbol('opaque metadata'); },
  async execute(this: void, services: Readonly<Services>, logger: Logger) { await services.gmail.search({ query: config.query }); await logger.info('structural'); } };
await runner.run(structural);
const actualParameters: Parameters<Job<Services>['execute']>['length'] = 2;
async function requiresReceiver(this: { config: typeof config }, services: Readonly<Services>, logger: Logger) { await services.gmail.search({ query: this.config.query }); await logger.info('bound'); }
const instanceJob = { jobId: 'instance', config, execute: requiresReceiver };
// @ts-expect-error an explicit required Job receiver cannot satisfy this:void
await runner.run(instanceJob);
// @ts-expect-error receiver variance also rejects a structural assignment
const unsafeReceiver: Job<Services> = instanceJob;
const bound: Job<Services> = { jobId: 'caller-bound', execute: requiresReceiver.bind({ config }) }; await runner.run(bound);
void actualParameters; void unsafeReceiver;
type More = Services & { ledger: { read(): Promise<number>; [Symbol.asyncDispose](): Promise<void> } };
const demanding: Job<More> = { jobId: 'more', async execute({ ledger }) { await ledger.read(); } };
// @ts-expect-error the factory did not provide Ledger
await runner.run(demanding);
// @ts-expect-error function-property execute rejects unsafe method-style assignment
const unsafe: Job<Services> = demanding;
// @ts-expect-error Runner cannot widen its provided services
const widened: JobRunner<typeof definitions & { ledger: { description: string; audits: {}; clientFactory(): Promise<More['ledger']> } }> = runner;
const mailOnly = createJobRunner({ ...core, services: mail });
// @ts-expect-error messageBuffer is no longer a Runner-injected capability
await mailOnly.run({ jobId: 'missing-buffer', async execute(services: Readonly<Services>) {} });
const otherBus = createMessageBus({ messageTypes: ['different'], handler() {} });
const wrongMessages = createJobRunner({ ...core, services: { ...mail, messageBuffer: createMessageBufferService(otherBus) } });
// @ts-expect-error different project message unions are incompatible services
await wrongMessages.run({ jobId: 'wrong-messages', async execute(services: Readonly<Services>) {} });
createJobRunner({ ...core, services: { optional: { description: "Synthetic resource-free Service", audits: {}, clientFactory: async () => ({ async read() {} }) } } });
// @ts-expect-error dispose must be asynchronous
createJobRunner({ ...core, services: { bad: { description: "Synthetic scoped Service", audits: {}, clientFactory: async () => ({ [Symbol.asyncDispose]() {} }) } } });
// @ts-expect-error dispose must return void
createJobRunner({ ...core, services: { bad: { description: "Synthetic scoped Service", audits: {}, clientFactory: async () => ({ async [Symbol.asyncDispose]() { return 1; } }) } } });
const namedLog = createJobRunner({ ...core, services: { log: { description: "Synthetic scoped Service", audits: {}, clientFactory: async () => ({ async read(input: { key: string }) { return input.key; }, async [Symbol.asyncDispose]() {} }) } } });
await namedLog.run({ jobId: 'named-log', async execute({ log }, logger) {
  (await log.read({ key: 'typed' })) satisfies string; await logger.info('separate Logger');
  // @ts-expect-error concrete service parameters remain precise even for the name log
  log.read({ key: 1 });
} });
declare const businessLogger: Logger, audit: AuditCallback;
audit({ event: 'sample.event', payload: { zero: -0 } }) satisfies Promise<void>;
// @ts-expect-error Logger contains only business logging methods
businessLogger.audit('unavailable');
// @ts-expect-error AuditCallback has no business logging capability
audit.info('unavailable');
// @ts-expect-error an object-shaped Logger is not the factory's audit function
createJobRunner({ ...core, services: { client: { description: "Synthetic scoped Service", audits: {}, clientFactory: (logger: Logger) => definitions.gmail.clientFactory(audit) } } });
const needsAudit = { jobId: 'audit-required', async execute(_services: Readonly<Services>, logger: Logger & { audit: AuditCallback }) { await logger.audit({ event: 'unavailable' }); } };
// @ts-expect-error a Job cannot require an audit-capable second parameter
await runner.run(needsAudit);
// @ts-expect-error strict function-property variance also rejects a method-style definition
const privilegedJob: Job<Services> = needsAudit;
void privilegedJob;
// @ts-expect-error factory must return an object
createJobRunner({ ...core, services: { client: { description: "Synthetic scoped Service", audits: {}, clientFactory: () => 1 } } });
// @ts-expect-error old Bus configuration has no compatibility branch
createJobRunner({ ...core, services: definitions, messageBus: bus });
// @ts-expect-error Job still returns Promise<void>
const wrongJob: Job<Services> = { jobId: 'wrong', async execute() { return 1; } };
const options = { ...core, services: definitions };
createJobRunner(options) satisfies JobRunner<typeof definitions>;
// @ts-expect-error a synchronous object return is not the factory contract
createJobRunner({ ...core, services: { client: { description: "Synthetic scoped Service", audits: {}, clientFactory: (audit: AuditCallback) => ({ async [Symbol.asyncDispose]() {} }) } } });
// @ts-expect-error a structural thenable is not a Promise-returning factory
createJobRunner({ ...core, services: { client: { description: "Synthetic scoped Service", audits: {}, clientFactory: (audit: AuditCallback) => ({ then(resolve: (value: {}) => void) { resolve({}); } }) } } });
void unsafe; void widened; void wrongJob;
` });
});

test("Record JobClients retains exact aliases, inferred services, empty defaults and optional access checks", () => {
  typecheck({ "__service_record__.ts": `

import { createJobRunner } from './index.ts';
import type { Job, JobRunner, JobClients } from './index.ts';
import type { AuditCallback } from '@lychee-tools/contract';
type Client = { read(input: { key: string }): Promise<{ value: string }>; [Symbol.asyncDispose](): Promise<void> };
type Services = { readonly cache: Client };
declare const services: Services;
services satisfies JobClients;
// @ts-expect-error the constraint does not add an open index to the concrete alias
services.missing;
// @ts-expect-error numeric values are not service sets
const numericServices: JobClients = 1;
// @ts-expect-error string values are not service sets
const stringServices: JobClients = 'primitive';
// @ts-expect-error null is not a service set
const nullServices: JobClients = null;
const resourceFreeMember: JobClients = { cache: { async read() {} } };
// @ts-expect-error explicit undefined is not a client object
const undefinedMember: JobClients = { cache: undefined };
// @ts-expect-error Job requires a service object
 type NumericJob = Job<number>;
// @ts-expect-error Runner requires a service object
 type StringRunner = JobRunner<string>;
// @ts-expect-error unions containing primitives are rejected
 type MixedJob = Job<Services | number>;
// @ts-expect-error the same guard applies to Runner
 type MixedRunner = JobRunner<Services | number>;
const recordDirectory = '/private/synthetic';
const definitions = { cache: { description: "Synthetic scoped Service", audits: { 'cache.read': { description: 'Read a key.', payloadSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } } } as const, clientFactory: async (audit: AuditCallback): Promise<Client> => ({
  async read({ key }) { await audit({ event: 'cache.read', payload: { key } }); return { value: key }; }, async [Symbol.asyncDispose]() {},
}) } };
declare const nullable: typeof definitions | null, mixed: typeof definitions | number, enabled: boolean;
// @ts-expect-error a nullable definition mapping is not valid configuration
createJobRunner({ recordDirectory, services: nullable });
// @ts-expect-error a union with a primitive is not a definition mapping
createJobRunner({ recordDirectory, services: mixed });
// @ts-expect-error a registered key needs a definition
createJobRunner({ recordDirectory, services: { bad: undefined } });
// @ts-expect-error conditional registration must omit the key, not set its value to undefined
createJobRunner({ recordDirectory, services: { bad: enabled ? definitions.cache : undefined } });
const runner = createJobRunner({ recordDirectory, services: definitions });
runner satisfies JobRunner<typeof definitions>;
const job: Job<Services> = { jobId: 'concrete', async execute(services, logger) {
  const value = await services.cache.read({ key: 'typed' }); value.value satisfies string;
  // @ts-expect-error service methods retain their original request
  await services.cache.read({ key: 1 });
  // @ts-expect-error the inferred service set has no extra keys
  services.other;
  // @ts-expect-error service results retain their original type
  const wrong: number = value.value;
  await logger.info('business'); void wrong;
} };
await runner.run(job);
const inferred = createJobRunner({ recordDirectory: '/private/synthetic', services: { cache: { description: "Synthetic scoped Service", audits: {}, clientFactory: async () => (services.cache) } } });
inferred satisfies JobRunner<{ cache: { description: string; audits: {}; clientFactory(): Promise<Client> } }>;
const optionalDefinitions: { cache?: typeof definitions.cache } = {};
const optionalRunner = createJobRunner({ recordDirectory, services: optionalDefinitions });
// @ts-expect-error a Job that requires cache cannot run with an optional registration
await optionalRunner.run(job);
await optionalRunner.run({ jobId: 'optional', async execute(services) {
  // @ts-expect-error Record constraint does not make an optional field Required
  await services.cache.read({ key: 'unchecked' });
  if (services.cache) (await services.cache.read({ key: 'checked' })).value satisfies string;
} });
const empty = createJobRunner({ recordDirectory, services: {} });
empty satisfies JobRunner;
await empty.run({ jobId: 'empty', async execute(services, logger) {
  // @ts-expect-error empty default services do not acquire a broad dictionary surface
  services.missing;
  await logger.info('empty');
} });
// @ts-expect-error factory inference cannot admit primitive results
createJobRunner({ recordDirectory: '/private/synthetic', services: { client: { description: "Synthetic scoped Service", audits: {}, clientFactory: async () => 1 } } });
void numericServices; void stringServices; void nullServices; void resourceFreeMember; void undefinedMember;
` });
});

test("Runner production sources and project-root contracts keep fulfillment-specific methods in their owning library", () => {
  const files = readdirSync(root, { recursive: true }).map(String).filter(name =>
    name.endsWith(".ts") && !name.startsWith("tests/") || !name.includes("/") && name.endsWith(".md"));
  for (const name of files) assert.doesNotMatch(readFileSync(resolve(root, name), "utf8"),
    /(?:updateFulfillmentProgress|setFulfillmentItems|setFulfillmentKind|FulfillmentProgressRequest|FulfillmentItemsRequest|FulfillmentKindRequest)/i, name);
});

test("Runner public surface is minimal and production sources have no business imports", () => {
  assert.deepEqual(Object.keys(Runner).sort(), [
    "RunnerError", "captureDecisionCommand", "captureDiagnostic", "checkConversationRecord", "conversationRecordSchema",
    "createConversationReader", "createConversationRunner", "createJobRunner", "rebuildConversationResults", "rebuildJobResults",
  ]);
  assert.deepEqual(Object.keys(Runner.createJobRunner({ recordDirectory: "/private/fixture", services: {  } })).sort(), ["getRunResult", "listJobs", "listRunResults", "rebuildJobResults", "run", "subscribeRecords"]);
  const runtimeImports: string[] = [];
  const files = readdirSync(root, { recursive: true }).map(String).filter(name => name.endsWith(".ts") && !/^(?:tests|dist|node_modules)\//.test(name));
  assert.ok(files.includes("store/catalog.ts") && files.includes("job/services.ts") && files.includes("conversation/runner.ts"));
  for (const name of files) {
    const path = resolve(root, name), source = ts.createSourceFile(name, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
    function check(specifier: string, typeOnly: boolean) {
      if (!specifier.startsWith(".")) {
        assert.match(specifier, /^(?:node:|@earendil-works\/pi-codemode$|ajv(?:-formats)?$|fs-ext$|json-schema$|typebox(?:\/compile)?$|@lychee-tools\/contract$)/, `${name}: ${specifier}`);
        if (!typeOnly && specifier.startsWith("@lychee-tools/contract")) runtimeImports.push(`${name}: ${specifier}`);
        return;
      }
      const target = resolve(dirname(path), specifier), local = relative(root, target);
      assert.ok(!local.startsWith("../"), `${name}: ${specifier}`);
      assert.ok(!local.startsWith("tests/"), `${name} must not depend on test factories`);
      if (name === "index.ts") return;
      assert.notEqual(local, "index.ts", `${name} must use internal owners instead of cycling through the public entry`);
      // The persisted Job schemas are contract leaves: lower layers and Conversation validate against them.
      const schemaLeaf = /^job\/(?:record|result)-schema\.ts$/.test(local);
      if (name !== "audit.ts" && (name.startsWith("store/") || !name.includes("/")) && !schemaLeaf) assert.doesNotMatch(local, /^(job|conversation)\//, `${name}: ${local}`);
      if (name.startsWith("job/")) assert.ok(!local.startsWith("conversation/"), `${name}: ${local}`);
      if (name.startsWith("conversation/") && local.startsWith("job/") && !schemaLeaf) {
        assert.ok(local === "job/queries.ts" || typeOnly && local === "job/types.ts", `${name}: only read-only Job queries are available`);
      }
    }
    function visit(node: ts.Node): void {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        check(node.moduleSpecifier.text, ts.isImportDeclaration(node) ? !!node.importClause?.isTypeOnly : node.isTypeOnly);
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteral(node.arguments[0])) check(node.arguments[0].text, false);
      ts.forEachChild(node, visit);
    }
    visit(source);
    assert.doesNotMatch(source.text, /process\.(?:env|exit|stdout|stderr)|console\./, name);
  }
  assert.deepEqual(runtimeImports.sort(), [
    ...["conversation/tools", "conversation/operations", "conversation/execute", "job/services", "services"]
      .map(name => `${name}.ts: @lychee-tools/contract`),
  ].sort());
});
