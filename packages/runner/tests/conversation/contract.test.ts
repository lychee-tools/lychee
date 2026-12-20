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
import {createConversationReader, createConversationRunner, type ToolDecision, type ConversationRunner, type ConversationRunnerOptions, type Conversation, type ConversationSummary, type ConversationRecord as RunRecord, type ConversationToolResult} from './index.ts';
// @ts-expect-error native declarations belong to the Service contract, not Runner
import type {ChatFunctionTool as RunnerDeclaration} from './index.ts';
// @ts-expect-error decisions have one public type
import type {ApprovalResult} from './index.ts';
// @ts-expect-error terminal failure is flat, not a separate public envelope
import type {ConversationFailure} from './index.ts';
import type {ChatAuditEntry, ChatModel} from '@lychee-tools/contract';
// @ts-expect-error ChatModel is owned by the Service contract, not re-exported by Runner
import type {ChatModel as RunnerChatModel} from './index.ts';
import {defineService,type JsonValue,type Service} from '@lychee-tools/contract';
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
declare const chatService: Service<ChatModel, ChatAuditEntry>;
const options={recordDirectory:'/private/fixture',instructions:'Synthetic',chatService,services:{}};
const runner:ConversationRunner=createConversationRunner(options);
type NativeAudit = {event:'chat.request';payload:{callId:string;tag:string}}
  | {event:'chat.response';payload:Extract<ChatAuditEntry,{event:'chat.response'}>['payload'] & {duration:number}};
declare const nativeChat: Service<ChatModel, NativeAudit>;
declare const auxSource: Service<{read():Promise<void>}, {event:'aux.read';payload:{count:number}}>;
const typed = createConversationRunner({...options,chatService:nativeChat,services:{aux:auxSource}});
type Rows<T> = T extends AsyncIterable<infer R> ? R : never;
declare const typedRow: Rows<ReturnType<Awaited<ReturnType<typeof typed.createConversation>>['subscribeRecords']>>;
if (typedRow.type === 'service.audit') {
  if (typedRow.service === 'chat') {
    if (typedRow.event === 'chat.request') typedRow.payload.tag satisfies string;
    else typedRow.payload.duration satisfies number;
  } else typedRow.payload.count satisfies number;
}
const empty = createConversationRunner({...options,chatService:nativeChat});
const existing = (await empty.getConversation({conversationId:'fixture'}))!;
type EmptyRecords = Rows<ReturnType<typeof existing.subscribeRecords>>;
declare const nativeRequest: Extract<EmptyRecords,{type:'service.audit';service:'chat';event:'chat.request'}>;
nativeRequest.payload.tag satisfies string;
const reader = createConversationReader({recordDirectory:options.recordDirectory});
type ReadRecords = Rows<ReturnType<NonNullable<Awaited<ReturnType<typeof reader.getConversation>>>['subscribeRecords']>>;
declare const requestOnly: Extract<ReadRecords,{type:'service.audit';service:'chat';event:'chat.request'}>;
// @ts-expect-error a standalone reader proves only the minimum protocol
requestOnly.payload.tag;
// @ts-expect-error an auxiliary Service cannot substitute for a ChatModel
createConversationRunner({...options,chatService:auxSource});
// @ts-expect-error a chat service is required independently of auxiliary services
createConversationRunner({recordDirectory:'/private/fixture',instructions:'Synthetic',services:{}});
// @ts-expect-error reserved auxiliary name
createConversationRunner({...options,services:{chat:chatService}});
const namedServices = { chat: chatService, other: chatService };
// @ts-expect-error a predeclared registry cannot include the reserved key either
createConversationRunner({...options,services:namedServices});
createConversationRunner({...options,services:{'not-chat🧮':chatService}});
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
const optionKeys:Equal<keyof ConversationRunnerOptions,'recordDirectory'|'instructions'|'clock'|'chatService'|'services'|'toolAudit'>=true;
void optionKeys;
import {Type} from 'typebox';
const inventory = defineService({ description: 'Synthetic', async createClient() { return {
  lookup(_input: object) { return 1; }, save(_input: object) { return 2; }, async [Symbol.asyncDispose]() {},
}; }, operations:{
  lookup:{description:'Inspect',kind:'read',inputSchema:Type.Object({}, {additionalProperties:false}),outputSchema:Type.Integer()},
  save:{description:'Write',kind:'write',inputSchema:Type.Object({}, {additionalProperties:false}),outputSchema:Type.Integer()},
} });
const registry={data:inventory};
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
