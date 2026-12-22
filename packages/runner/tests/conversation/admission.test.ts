import { parametersFixture } from "./operation-fixtures.ts";
import { fixtureMetrics } from "./fixture-summary.ts";
/** Runtime admission is bound to the exact captured proposal batch, never reconstructed from history. */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile,mkdtemp,realpath,rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { testGuardMs } from "../hang-guard.ts";
import Ajv from "ajv";
import { ConversationFile } from "../../conversation/files.ts";
import { ConversationExecution } from "../../conversation/execute.ts";
import { captureConversationConfig } from "../../conversation/config.ts";
import { ConversationState,type ConversationPayload,type ConversationObservation,type ToolArgumentAdmission } from "../../conversation/state.ts";
import { checkConversationRecord,type ConversationRecord,type ToolDecision } from "../../index.ts";
import { summarizeTurn } from "../../conversation/turn-summary.ts";

import { code } from "../fixtures.ts";
import { stage2AuditServices, answer,conversationFixture,injectedOptions,modelFixture,send,until } from "./fixtures.ts";

const conversationId="fixture",at="2026-01-01T00:00:00.000Z";
const request:ConversationPayload={type:"tool.request",callId:"call-raw",itemId:"fc_separate",name:"write",arguments:{count:"bad"},kind:"write"};
const approval:ConversationPayload={type:"tool.decision",callIds:["call-raw"],decision:"approve"};
const response:ConversationPayload={type:"tool.response",callId:"call-raw",status:"completed",result:true};
const nativeAudit:ConversationPayload[]=[
  {type:"service.audit",service:"chat",event:"chat.request",payload:{callId:"model",provider:"fixture",model:"fixture",timeoutMs:1000,
    instructionsSha256:"a".repeat(64),toolsSha256:"b".repeat(64)}},
  {type:"service.audit",service:"chat",event:"chat.response",payload:{callId:"model",status:"completed",elapsedMs:1,
    tokenUsage:{inputTokens:7,outputTokens:2,cacheReadTokens:0,cacheWriteTokens:0,reasoningTokens:0}}},
];
const start:ConversationPayload[]=[{type:"turn.user",message:"Question"},{type:"turn.start",turnSequence:2,instructions:"Synthetic"}];
const end:ConversationPayload={type:"turn.end",turnSequence:2,status:"failed",errorCode:"INTERRUPTED",errorMessage:"Interrupted"};
function row(state:ConversationState,payload:ConversationPayload):ConversationRecord {
  const fact={...payload,conversationId,at,sequence:state.sequence+1};assert(checkConversationRecord(fact));return fact;
}
function stateFixture(){
  const state=new ConversationState(conversationId, stage2AuditServices);
  const observe=(payload:ConversationPayload,options?:ConversationObservation)=>state.observe(row(state,payload),options);
  for(const entry of [{type:"conversation.info"} as const,...start,...nativeAudit])observe(entry);
  return {state,observe};
}

test("history retains an unusual captured object without recompiling or lending a live grant",async t=>{
  t.mock.method(Ajv.prototype,"compile",()=>assert.fail("history compiled current parameters"));
  const {state,observe}=stateFixture();observe(request);
  assert.equal(state.active!.tools.get("call-raw")!.admission,undefined);
  assert.deepEqual(state.pendingDecisionGroupHeads(),[]);
  assert.throws(()=>state.fork().observe(row(state,approval),{live:true}),code("INVALID_DATA"));
  observe(approval);
  assert.throws(()=>state.fork().observe(row(state,{type:"tool.start",callId:"call-raw"}),{live:true}),code("INVALID_DATA"));
  observe(response);const turn=observe(end);assert(turn);
  assert.equal(state.active,undefined);
  assert.deepEqual(fixtureMetrics((await summarizeTurn(stage2AuditServices,turn)).summary).chat.tokenUsage,{requests:1,incompleteRequests:0,inputTokens:7,outputTokens:2,
    cacheReadTokens:0,cacheWriteTokens:0,reasoningTokens:0});
  assert.equal(state.lastInstructions,"Synthetic");
});

test("capture owns its admission value across queue forks; serialized proposal carries no grant",()=>{
  const {state,observe}=stateFixture();
  const marker:{status:"invalid";message:string}={status:"invalid",message:"Original reason"};
  const dispositions=new Map<string,ToolArgumentAdmission>([["call-raw",marker]]);
  observe(request,{live:true,toolAdmissions:dispositions});
  marker.message="corrupted after return";dispositions.set("call-raw",{status:"valid"});
  const checked=state.fork().active!.tools.get("call-raw")!.admission;
  assert.deepEqual(checked,{status:"invalid",message:"Original reason"});assert(Object.isFrozen(checked));
  assert.deepEqual(state.pendingDecisionGroupHeads(),[]);
  assert.throws(()=>state.fork().observe(row(state,approval),{live:true}),code("INVALID_DATA"));
  assert.throws(()=>state.fork().observe(row(state,{type:"tool.start",callId:"call-raw"}),{live:true}),code("INVALID_DATA"));
});

test("a live response must carry an exact admission map; failures cannot publish an accepted prefix",async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),"admission-fixture-")));t.after(()=>rm(root,{recursive:true,force:true}));
  const file=await ConversationFile.create(root,conversationId,async () => {}, stage2AuditServices);
  await file.update(()=>file.append([...start,...nativeAudit]));
  const before=await readFile(file.path),prev=file.state;
  const valid={status:"valid" as const};
  for(const wrong of [undefined,new Map([["fc_separate",valid]]),new Map([["call-raw",valid],["extra",valid]]),new Map([["call-raw",{status:"unknown"} as never]])]){
    await assert.rejects(file.update(()=>file.append([{type:"turn.assistant",message:"candidate"},request],wrong)),code("INVALID_ARGUMENT"));
    assert.deepEqual(await readFile(file.path),before);assert.equal(file.state,prev);assert.equal(file.fault,undefined);
  }
  await file.update(()=>file.append([request],new Map([["call-raw",valid]])));
  assert.deepEqual(file.state.pendingDecisionGroupHeads(),["call-raw"]);
  assert.doesNotMatch(await readFile(file.path,"utf8"),/"admission"|"toolAdmissions"/);
});

test("a service ownership check waits for an in-flight decision append to publish its file identity", { timeout: testGuardMs }, async t => {
  const f = await conversationFixture(t), config = captureConversationConfig(injectedOptions(f.options));
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let guardCalls = 0, pauseAt = -1;
  const file = await ConversationFile.create(await realpath(f.parent), conversationId, async () => {
    if (++guardCalls === pauseAt) { entered.resolve(); await finish.promise; }
  }, stage2AuditServices);
  await file.update(() => file.append([...start, ...nativeAudit, request], new Map([["call-raw", { status: "valid" }]])));
  const execution = new ConversationExecution(file, config);
  pauseAt = guardCalls + 2; // The second guard in append runs after the raw bytes are written, before ACK.
  const append = file.update(() => file.append([approval]));
  await Promise.race([entered.promise, append.then(() => assert.fail("append did not reach the post-write gate"))]);
  const check = file.check;
  let checkedEarly = false;
  const checkMock = t.mock.method(file, "check", async () => {
    checkedEarly = true;
    return check.call(file);
  });
  const checking = execution.checkOwnership();
  const raced = checkedEarly;
  finish.resolve();
  await Promise.all([append, checking]);
  assert.equal(raced, false);
  assert.equal(checkMock.mock.callCount(), 1);
  assert.equal(file.fault, undefined);
});

test("approve and reject queued during a mixed proposal append cannot outrun admission", { timeout: testGuardMs }, async t => {
  const model = modelFixture(t), executed: unknown[] = [];
  const entered = Promise.withResolvers<ConversationFile>(), publish = Promise.withResolvers<void>();
  const preparationQueued = Promise.withResolvers<void>(), bothDecisionsQueued = Promise.withResolvers<void>();
  const decide = Promise.withResolvers<void>();
  t.after(() => { publish.resolve(); decide.resolve(); });
  const f = await conversationFixture(t, { fixtureOperations: [{ name: "write", kind: "write", description: "Synthetic",
    parameters: parametersFixture({ type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false }),
    resultSchema: { type: "boolean" }, invoke(args) { executed.push(args.count); return true; },
  }] });
  const invalid = "invalid_full", valid = "valid_full";
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [
    { type: "tool.request", callId: invalid, itemId: "fc_invalid", data: { name: "fixture_write", arguments: { count: "bad" } } },
    { type: "tool.request", callId: valid, itemId: "fc_valid", data: { name: "fixture_write", arguments: { count: 7 } } },
  ] } : answer();
  const choices = ["approve", "reject"] as const;
  const command = new AsyncLocalStorage<typeof choices[number]>();
  const append = ConversationFile.prototype.append, update = ConversationFile.prototype.update;
  const queued: Array<typeof choices[number]> = [], settled: Array<typeof choices[number]> = [];
  let targetPath: string | undefined, publishing = false;
  t.mock.method(ConversationFile.prototype, "append", async function(this: ConversationFile, ...args: Parameters<typeof append>) {
    const ids = args[0].filter(row => row.type === "tool.request").map(row => row.callId);
    if (ids.includes(invalid)) {
      assert.deepEqual(ids, [invalid, valid], "both writes belong to the same paused append");
      targetPath = this.path; publishing = true; entered.resolve(this);
      await publish.promise;
    }
    return Reflect.apply(append, this, args);
  });
  t.mock.method(ConversationFile.prototype, "update", function<T>(this: ConversationFile, operation: () => T | Promise<T>): Promise<T> {
    const choice = command.getStore();
    if (this.path !== targetPath || !choice) return update.call(this, operation) as Promise<T>;
    // Preparation coalesces behind the paused append. After it resolves, observe
    // both actual decision operations entering the real file queue before either runs.
    if (publishing) {
      const pending = update.call(this, operation) as Promise<T>;
      preparationQueued.resolve();
      return pending;
    }
    const pending = update.call(this, async () => { await decide.promise; return operation(); }) as Promise<T>;
    queued.push(choice);
    if (queued.length === choices.length) bothDecisionsQueued.resolve();
    return pending;
  });
  const bytes = await readFile(f.ledgerFile), { runId } = await send(f.runner, { text: "Synthetic queued admission race" });
  const file = await entered.promise, handle = (await f.runner.getConversation({ conversationId: runId }))!;
  assert.deepEqual(file.state.pendingDecisionGroupHeads(), [], "neither proposal is published yet");
  const attempts = Promise.allSettled(choices.map(choice => command.run(choice, () => handle.decide({ callIds: [invalid], decision: choice }).finally(() => { settled.push(choice); }))));
  await preparationQueued.promise;
  assert.deepEqual(settled, [], "commands cannot settle ahead of proposal publication");
  publishing = false; publish.resolve();
  await bothDecisionsQueued.promise;
  assert.deepEqual(queued.slice().sort(), [...choices]);
  assert.deepEqual(settled, [], "both commands are waiting in the file queue");
  decide.resolve();
  for (const result of await attempts) {
    assert.equal(result.status, "rejected");
    assert.ok(code("INVALID_ARGUMENT")(result.reason));
  }
  assert.deepEqual(file.state.pendingDecisionGroupHeads(), [valid]);
  assert.deepEqual(executed, []);
  assert.deepEqual(await readFile(f.ledgerFile), bytes);
  await assert.rejects(file.update(() => file.append([{ type: "tool.response", callId: invalid, status: "completed", result: true }])), code("INVALID_ARGUMENT"));

  const grant: ToolDecision = { callIds: [valid], decision: "approve" };
  await handle.decide(grant);
  await until(f.runner, runId, view => view.status === "idle");
  const history = (await readFile(file.path, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line) as ConversationRecord);
  assert.deepEqual(history.filter(row => row.type === "tool.decision").map(({ type, callIds, decision }) => ({ type, callIds, decision })), [{ type: "tool.decision", ...grant }]);
  assert.deepEqual(history.filter(row => row.type === "tool.start").map(row => row.callId), [valid]);
  const results = history.filter(row => row.type === "tool.response");
  assert.deepEqual(results.map(({ callId, status }) => [callId, status]), [[invalid, "failed"], [valid, "completed"]]);
  const [failed, completed] = results;
  assert.deepEqual(failed.result, { code: "INVALID_ARGUMENT", message: "Invalid tool arguments at /count: must be integer [#/properties/count/type]" });
  assert.equal(completed.result, true);
  assert.deepEqual(executed, [7]);
  assert.deepEqual(await readFile(f.ledgerFile), bytes);
  assert.equal(model.calls.length, 2);
  assert.deepEqual(model.calls[1].native.input.flatMap(item => item.type === "function_call_output" && typeof item.output === "string"
    ? [[item.call_id, JSON.parse(item.output)]] : []), [
    [invalid, { status: "failed", result: failed.result }],
    [valid, { status: "completed", result: true, review: { decision: "approve" } }],
  ]);
});
