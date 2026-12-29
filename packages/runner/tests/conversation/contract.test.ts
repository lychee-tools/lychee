/** Public synchronous handle and explicitly approved tool capabilities, checked against actual exports. */
import assert from "node:assert/strict";
import { Compile } from "typebox/compile";
import { conversationRecordSchema } from "../../index.ts";
import { resolve } from "node:path";
import test from "node:test";
import ts from "typescript";

test("conversation APIs and tool bindings have one explicit public contract", () => {
  const file = resolve(import.meta.dirname, "../../__conversation_contract.ts");
  const source = `
import {createConversationReader, createConversationRunner, createJobRunner, type ToolDecision, type ConversationRunner, type ConversationRunnerOptions, type Conversation, type ConversationSummary, type ConversationRecord as RunRecord, type ConversationToolResult} from './index.ts';
// @ts-expect-error native declarations belong to the Service contract, not Runner
import type {ChatFunctionTool as RunnerDeclaration} from './index.ts';
// @ts-expect-error decisions have one public type
import type {ApprovalResult} from './index.ts';
// @ts-expect-error terminal failure is flat, not a separate public envelope
import type {ConversationFailure} from './index.ts';
import type {AuditEntryOf, ChatModel} from '@lychee-tools/contract';
import { chatRequest, chatSuccess, chatFailure, type createChatService } from './tests/fixtures/chat.ts';
import { event, payload, text, number } from './tests/fixtures/audit-events.ts';
// @ts-expect-error ChatModel is owned by the Service contract, not re-exported by Runner
import type {ChatModel as RunnerChatModel} from './index.ts';
import {createService,type JsonValue,type Service} from '@lychee-tools/contract';
// @ts-expect-error removed along with caller-defined tools
import type {ConversationTool} from './index.ts';
// @ts-expect-error removed along with caller-defined tools
import type {ConversationToolContext} from './index.ts';
// @ts-expect-error removed along with caller-defined tools
import type {ConversationToolClients} from './index.ts';
// @ts-expect-error removed along with caller-defined tools
import type {ToolArguments} from './index.ts';
// @ts-expect-error conversation execution has no budget configuration type
import type {ConversationBudgets} from './index.ts';
declare const chat: ReturnType<typeof createChatService>;
const options={recordDirectory:'/private/fixture',instructions:'Synthetic',services:{chat}};
const runner:ConversationRunner=createConversationRunner(options);
const nativeAudits = {
  'chat.request': event('Prepared the call', payload({ ...chatRequest.properties, tag: text }, [...chatRequest.required, 'tag'])),
  'chat.response': event('Finished the call', { anyOf: [
    payload({ ...chatSuccess.properties, duration: number }, [...chatSuccess.required, 'duration']),
    payload({ ...chatFailure.properties, duration: number }, [...chatFailure.required, 'duration']),
  ] }),
};
type NativeAudit = AuditEntryOf<typeof nativeAudits>;
declare const nativeChat: Service<ChatModel, typeof nativeAudits> & {
  summarizeAudit(entries: AsyncIterable<NativeAudit>): Promise<{ requests: number }>;
};
const auxAudits = { 'aux.read': event('Read a count', payload({ count: number }, ['count'])) };
declare const auxSource: Service<{read():Promise<void>}, typeof auxAudits>;
const shared = {chat:nativeChat,aux:auxSource};
shared.chat.audits['chat.response'].payloadSchema.anyOf[0].properties.duration.type satisfies 'number';
const typedOptions: ConversationRunnerOptions<typeof shared> = {...options, services:shared};
const typed = createConversationRunner({...options,services:shared});
typed satisfies ConversationRunner<typeof shared>;
createConversationRunner(typedOptions);
const jobs = createJobRunner({recordDirectory:options.recordDirectory,services:shared});
jobs.run({jobId:'same-registry',async execute(clients) { clients.chat satisfies ChatModel; }});
const nativeHandle = await typed.createConversation();
(await nativeHandle.getSummary()).latestResult?.summary.chat.requests satisfies number | undefined;
(await nativeHandle.listRunResults())[0].summary.chat.requests satisfies number;
(await typed.listConversations())[0].results[0].summary.chat.requests satisfies number;
type Rows<T> = T extends AsyncIterable<infer R> ? R : never;
declare const typedRow: Rows<ReturnType<Awaited<ReturnType<typeof typed.createConversation>>['subscribeRecords']>>;
if (typedRow.type === 'service.audit') {
  if (typedRow.service === 'chat') {
    if (typedRow.event === 'chat.request') typedRow.payload.tag satisfies string;
    else typedRow.payload.duration satisfies number;
  } else typedRow.payload.count satisfies number;
}
const chatOnly = createConversationRunner({...options,services:{chat:nativeChat}});
const existing = (await chatOnly.getConversation({conversationId:'fixture'}))!;
type ChatOnlyRecords = Rows<ReturnType<typeof existing.subscribeRecords>>;
declare const nativeRequest: Extract<ChatOnlyRecords,{type:'service.audit';service:'chat';event:'chat.request'}>;
nativeRequest.payload.tag satisfies string;
(await existing.listRunResults())[0].summary.chat.requests satisfies number;
const reader = createConversationReader({recordDirectory:options.recordDirectory});
type ReadRecords = Rows<ReturnType<NonNullable<Awaited<ReturnType<typeof reader.getConversation>>>['subscribeRecords']>>;
declare const requestOnly: Extract<ReadRecords,{type:'service.audit';service:'chat';event:'chat.request'}>;
// @ts-expect-error a standalone reader proves only the minimum protocol
requestOnly.payload.tag;
// @ts-expect-error an auxiliary Service cannot substitute for a ChatModel
createConversationRunner({...options,services:{chat:auxSource}});
// @ts-expect-error the primary model is a required entry of the registry
createConversationRunner({...options,services:{aux:auxSource}});
createConversationRunner({...options,services:{chat,'not-chat🧮':chat}});
// @ts-expect-error the Runner itself does not bind a site ledger
createConversationRunner({...options,ledgerFile:'/private/fixture.yaml'});
// @ts-expect-error a removed option is rejected, not silently defaulted
createConversationRunner({...options,budgets:{}});
// @ts-expect-error there is no Runner budget error
const budgetError:import('./index.ts').RunnerErrorCode='BUDGET_EXCEEDED';
// @ts-expect-error conversation terminal facts have no budget outcome
const budgetOutcome:Extract<RunRecord,{type:'turn.end',status:'failed'}>['errorCode']='BUDGET_EXCEEDED';
// @ts-expect-error factory is synchronous
const asynchronous:Promise<ConversationRunner>=createConversationRunner(options);
// @ts-expect-error removed option
createConversationRunner({...options,tools:[]});
// @ts-expect-error model factory injection is not a production option
createConversationRunner({...options,llm:()=>({})});
// @ts-expect-error no explicit lifecycle methods
runner.start();
// @ts-expect-error no close operation for a persistent conversation
runner.close();
// @ts-expect-error Conversation is addressed by conversationId, not a Job runId
runner.getConversation({runId:'r00000001'});
// @ts-expect-error transport snapshots are not public
import type {Message,PendingInput} from './index.ts';
// @ts-expect-error there is one subscription name
runner.watch({runId:'r00000001',signal:new AbortController().signal});
// @ts-expect-error subscription cancellation is mandatory
(await runner.createConversation()).subscribeRecords({});
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const optionKeys:Equal<keyof ConversationRunnerOptions,'recordDirectory'|'instructions'|'services'>=true;
void optionKeys;
import {Type} from 'typebox';
const inventory = createService({ description: 'Synthetic', audits: {}, async clientFactory() { return {
  async lookup(_input: object) { return 1; }, async save(_input: object) { return 2; }, async [Symbol.asyncDispose]() {},
}; }, operations:{
  lookup:{description:'Inspect',kind:'read',inputSchema:Type.Object({}, {additionalProperties:false}),outputSchema:Type.Integer()},
  save:{description:'Write',kind:'write',inputSchema:Type.Object({}, {additionalProperties:false}),outputSchema:Type.Integer()},
} });
const registry={chat,data:inventory};
createConversationRunner({...options,services:registry});
// @ts-expect-error auxiliary tool exposure is configured solely by the registry
createConversationRunner({...options,services:registry,agent:{expose:['data']}});
const rows:ConversationSummary[]=await runner.listConversations();
const conversation:Conversation=await runner.createConversation();
const handle:Promise<Conversation|null>=runner.getConversation({conversationId:'r00000001'});
const summary:Promise<ConversationSummary>=conversation.getSummary();
type SummaryMethod=Equal<Conversation['getSummary'],()=>Promise<ConversationSummary>>;
const summaryMethod:SummaryMethod=true;void summary;void summaryMethod;void handle;
// @ts-expect-error lookup takes an identity object
runner.getConversation('r00000001');
// @ts-expect-error direct summary lookup requires an identity
runner.getConversation();
// @ts-expect-error direct summary lookup accepts exactly one argument
runner.getConversation({conversationId:'r00000001'},{});
runner.rebuildConversationResults() satisfies Promise<void>;
// @ts-expect-error rebuilding covers every conversation, without arguments
runner.rebuildConversationResults({runId:'r00000001'});
rows[0].runCount satisfies number;
rows[0].latestResult?.summary satisfies Record<string, JsonValue> | undefined;
rows[0].results[0].summary.arbitrary satisfies JsonValue;
type SummaryKeys=Equal<keyof ConversationSummary,'conversationId'|'createdAt'|'updatedAt'|'runCount'|'latestResult'|'results'>;
const summaryKeys:SummaryKeys=true;void summaryKeys;
// @ts-expect-error live state belongs only to Conversation
rows[0].status;
// @ts-expect-error pending state is exposed only in Conversation details
rows[0].pendingInputCount;
const result:Promise<void>=conversation.sendMessage({text:'hello'});
const approval:ToolDecision={callIds:['native'],decision:'approve',reason:''};
conversation.decide(approval) satisfies Promise<void>;
// @ts-expect-error commands are bound to a Conversation handle
runner.decide(approval);
// @ts-expect-error bound handles do not accept identity overrides
conversation.sendMessage({conversationId:'other',approval});
// @ts-expect-error bound handle identity is readonly
conversation.conversationId='other';
// @ts-expect-error approval decision is closed
const badApproval:ToolDecision={...approval,decision:'later'};
void badApproval;
type Methods=Equal<keyof ConversationRunner,'createConversation'|'getConversation'|'listConversations'|'rebuildConversationResults'>;
const publicMethods:Methods=true;void publicMethods;
type RecordSubscription=Equal<Conversation['subscribeRecords'],(input:{signal:AbortSignal})=>AsyncIterable<RunRecord>>;
const recordSubscription:RecordSubscription=true;void recordSubscription;
const records:AsyncIterable<RunRecord>=conversation.subscribeRecords({signal:new AbortController().signal});
// @ts-expect-error cancellation is the only subscription option
conversation.subscribeRecords({signal:new AbortController().signal,extra:()=>{}});
for await(const value of records){value satisfies RunRecord;value.sequence satisfies number;break;}
conversation.listRunResults() satisfies Promise<readonly import('./index.ts').ConversationRunResult[]>;
conversation.stop() satisfies Promise<void>;
// @ts-expect-error snapshots are not a handle capability
conversation.messages;
// @ts-expect-error no steering mode
conversation.sendMessage({text:'change',mode:'steer'});
const tool:ConversationToolResult={status:'completed',result:{value:1}};
// @ts-expect-error result data must be JSON
const nonJson:ConversationToolResult={status:'completed',result:new Date()};
void rows;void result;void tool;
`;
  const options: ts.CompilerOptions = { noEmit: true, strict: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, esModuleInterop: true };
  const host = ts.createCompilerHost(options), original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...args) => name === file ? ts.createSourceFile(name, source, version, true) : original(name, version, ...args);
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([file], options, host));
  assert.equal(diagnostics.length, 0, ts.formatDiagnosticsWithColorAndContext(diagnostics, host));
});

test("published record schema rejects the retired envelope and keeps chat extensions under payload", () => {
  const base = { conversationId:"synthetic",at:"2026-01-01T00:00:00.000Z",sequence:2 };
  const wire = Compile(conversationRecordSchema);
  const payload = { callId: "model", status: "completed", elapsedMs: 1 };
  const completed = { ...base, type: "service.audit", service: "chat", event: "chat.response", payload };
  assert(wire.Check(completed));
  assert(wire.Check({ ...completed, payload: { ...payload, extension: { values: [null, 4] } } }));
  assert(!wire.Check({ ...completed, extension: {} }));
  assert(!wire.Check({...base,type:"llm.response",callId:"model",data:{response:{status:"completed"}}}));
  assert(Object.isFrozen(conversationRecordSchema));
});
