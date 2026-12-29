import { parametersFixture } from "./operation-fixtures.ts";
import { operation } from "./operation-fixtures.ts";
/** Runtime argument capture, exact invalid-argument evidence and continued admission. */
import assert from "node:assert/strict";
import { readFile,realpath } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { type JsonValue } from "@lychee-tools/contract";
import { type ConversationRecord } from "../../index.ts";
import type { FixtureOperation } from "./fixtures.ts";
import { ConversationFile } from "../../conversation/files.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { compileToolSchema } from "../../conversation/tools.ts";
import { jsonObject } from "../record-view.ts";
import { llmClient } from "../fixtures/services.ts";
import { answer,conversationFixture,createConversationRunner,isToolResult,modelFixture,noArguments,send, submitDecision,stop,snapshot,until } from "./fixtures.ts";

const parameters = parametersFixture({ type: "object", properties: { rows: { type: "array", minItems: 1, items: {
  type: "object", properties: { count: { type: "integer", minimum: 1 } }, required: ["count"], additionalProperties: false,
} } }, required: ["rows"], additionalProperties: false });
const good = { rows: [{ count: 2 }] }, bad = { rows: [{ count: "2" }] };
const call = (callId: string, args: Record<string, JsonValue> = bad, name = "fixture_save") => ({ type: "tool.request" as const, callId, data: { name, arguments: args } });
const approval = (callId: string, decision: "approve" | "reject" = "approve") => ({ callIds: [callId], decision });
const write = (invoke: FixtureOperation["invoke"]): FixtureOperation => ({
  kind: "write", name: "save", description: "Synthetic", parameters, resultSchema: { type: "boolean" }, invoke,
});
const argumentCases: [Record<string, JsonValue>, RegExp][] = [
  [bad, /\/rows\/0\/count: must be integer/], [{ rows: [] }, /\/rows: must NOT have fewer than 1 items/],
  [{ rows: [{ count: 0 }] }, /\/rows\/0\/count: must be >= 1/], [{}, /required property 'rows'/],
  [{ ...good, extra: { untouched: [null, false, "original"] } }, /additional properties.*extra/],
];

function failure(value:JsonValue){
  const fact=jsonObject(value);
  assert.deepEqual(Object.keys(fact).sort(),["code","message"]);
  assert.equal(fact.code,"INVALID_ARGUMENT");
  assert(typeof fact.message==="string"&&fact.message.length<=1024&&fact.message.isWellFormed());
  return fact.message;
}
async function raw(root:string,conversationId:string):Promise<ConversationRecord[]> {
  return (await readFile(join(root,"conversations",conversationId+".jsonl"),"utf8")).trimEnd().split("\n").map(line=>JSON.parse(line));
}
for(const [args,reason] of argumentCases)test(`invalid write stays a single failed proposal and can be corrected explicitly: ${reason}`,async t=>{
  const model=modelFixture(t),seen:unknown[]=[],original=structuredClone(args);
  const f=await conversationFixture(t,{fixtureOperations:[write(input=>{seen.push(input);return true;})]});
  model.reply=()=>model.calls.length===1?{status:"completed",output:[call("bad",args)]}
    :model.calls.length===2?{status:"completed",output:[call("corrected",good)]}:answer();
  const {runId}=await send(f.runner,{text:"Synthetic correction"});
  await until(f.runner,runId,v=>v.pendingApprovals?.includes("corrected")===true);
  await submitDecision(f.runner,runId,approval("corrected"));
  const view=await until(f.runner,runId,v=>v.status==="idle"),responses=view.messages.filter(isToolResult);
  assert.deepEqual(responses.map(m=>[m.callId,m.status]),[["bad","failed"],["corrected","completed"]]);
  assert.match(failure(responses[0].result),reason);
  const output=model.calls[1].native.input.find(item=>item.type==="function_call_output");
  assert(output?.type==="function_call_output"&&typeof output.output==="string");
  assert.equal(output.call_id,"bad");
  assert.deepEqual(JSON.parse(output.output),{status:"failed",result:responses[0].result});
  const first=view.messages.find(row=>row.type==="tool.request");
  assert(first?.type==="tool.request");assert.deepEqual(first.arguments,original);assert.deepEqual(args,original);
  assert.deepEqual(structuredClone(seen),[good]);assert.equal(model.calls.length,3);
  const rows=await raw(f.recordDirectory,runId);
  assert.deepEqual(rows.filter(row=>row.type==="tool.start").map(row=>row.callId),["corrected"]);
  const end=rows.at(-1);assert(end?.type==="turn.end"&&end.status==="completed");
  const reader=createConversationRunner({...f.options,fixtureOperations:[]});
  assert.deepEqual(await snapshot(reader,runId),view,"archived calls are readable without their registered operation");
});
test("invalid native write and CodeMode script do not bind services or gain a proposal; new corrected write requires its own vote",async t=>{
  const model=modelFixture(t);let auxiliaryFactories=0,bindings=0;const actual=llmClient.create;
  const replace=t.mock.method(llmClient,"create",(...args:Parameters<typeof actual>)=>{auxiliaryFactories++;return Reflect.apply(actual,undefined,args);});
  const seen:unknown[]=[];
  const f=await conversationFixture(t,{ configureServices: services => ({ ...services, probe: {
    description: "Synthetic probe", audits: {}, operations: { read: operation("read", "Read", noArguments, {type:"boolean"}) },
    async clientFactory() { return { async read() { bindings++; return true; }, async [Symbol.asyncDispose]() {} }; },
  } }), fixtureOperations:[write(input=>{seen.push(input);return true;})]});
  model.reply=()=>model.calls.length===1?{status:"completed",output:[call("invalid-write"),call("invalid-code",{code:1},"run_code")]}
    :model.calls.length===2?{status:"completed",output:[call("corrected",good)]}:answer();
  const {runId}=await send(f.runner,{text:"Synthetic"});
  const parked=await until(f.runner,runId,v=>v.pendingApprovals?.includes("corrected")===true);
  assert.deepEqual(parked.pendingApprovals,["corrected"]);
  assert.equal(auxiliaryFactories,0);assert.equal(bindings,0);assert.deepEqual(seen,[]);
  for(const conversationId of ["invalid-write","invalid-code"])await assert.rejects(submitDecision(f.runner, runId, approval(conversationId)));
  await submitDecision(f.runner, runId, approval("corrected"));await until(f.runner,runId,v=>v.status==="idle");replace.mock.restore();
  assert.deepEqual(structuredClone(seen),[good]);
  const rows=await raw(f.recordDirectory,runId);
  assert.deepEqual(rows.filter(row=>row.type==="tool.decision").map(row=>row.callIds),[["corrected"]]);
  assert.deepEqual(rows.filter(row=>row.type==="tool.start").map(row=>row.callId),["corrected"]);
  for(const row of rows) if(row.type==="tool.response"&&row.status==="failed") failure(row.result);
});
test("fault before atomic invalid-argument projection cannot execute a sibling or synthesize a reply during recovery",async t=>{
  const model=modelFixture(t),f=await conversationFixture(t,{fixtureOperations:[write(()=>assert.fail("no tool on recording failure"))]});
  model.reply=()=>({status:"completed",output:[call("invalid"),call("valid",good)]});
  const append=ConversationFile.prototype.append;const failed=Promise.withResolvers<void>();
  const mock=t.mock.method(ConversationFile.prototype,"append",async function(this:ConversationFile,...args:Parameters<typeof append>){
    if(args[0].some(record=>record.type==="tool.response"&&record.status==="failed")){
      failed.resolve();throw this.fail(new Error("synthetic write failure"));
    }
    return Reflect.apply(append,this,args);
  });
  const {runId}=await send(f.runner,{text:"Synthetic recording fault"});await failed.promise;
  const root=await realpath(f.recordDirectory);await conversationTesting.drain(root);await conversationTesting.releaseOwner(root);mock.mock.restore();
  const prefix=await raw(f.recordDirectory,runId);
  assert(prefix.some(row=>row.type==="service.audit"&&row.event==="chat.response"));
  assert(!prefix.some(row=>row.type==="tool.request"||row.type==="tool.start"||row.type==="tool.response"));
  const reopen=createConversationRunner(f.options);await stop(reopen,{runId});
  assert.equal(model.calls.length,1);const rows=await raw(f.recordDirectory,runId),end=rows.at(-1);
  assert.deepEqual(rows.slice(0,prefix.length),prefix);
  assert(end?.type==="turn.end"&&end.status==="failed"&&end.errorCode==="INTERRUPTED");
});
test("validation reasons stay bounded, retain location/constraint, and never applyChanges or repair input", () => {
  const key = "x".repeat(10_000) + "😀", input = { ...good, [key]: { nested: [null, false] } }, before = structuredClone(input);
  const validate = compileToolSchema(parameters), issue = validate.issue(input);
  assert.ok(issue && issue.length <= 1024 && issue.isWellFormed()); assert.match(issue, /additional properties/);
  assert.deepEqual(input, before); assert.equal(validate.issue(good), undefined);
  assert.equal(validate.issue(bad)?.includes("/rows/0/count: must be integer"), true);
  assert.deepEqual(bad, { rows: [{ count: "2" }] });
});
