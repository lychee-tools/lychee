/** Global instructions and native tool declarations are versioned by durable claims, not chat bodies. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { chatToolsSha256 } from "../fixtures/chat.ts";
import { checkConversationRecord,type ConversationRecord, createJobRunner } from "../../index.ts";
import { ConversationState } from "../../conversation/state.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { io } from "../../store/files.ts";
import { runIdEntropy } from "../../store/ids.ts";
import { configuration,isRawConversationPath,job,runRecords } from "../fixtures.ts";
import { type FixtureOperation, answer,conversationFixture,createConversationRunner,modelFixture,noArguments,send,stop,until } from "./fixtures.ts";

const first="old stable policy",second="fresh stable policy";
const hash=(text:string)=>createHash("sha256").update(text).digest("hex");
const declaration=(name:string):FixtureOperation=>({
  name,kind:"write",description:"Synthetic declaration",parameters:noArguments,resultSchema:{type:"boolean"},invoke(){return assert.fail("not an execution test");},
});
const pathFor=(root:string,conversationId:string)=>join(root,"conversations",conversationId+".jsonl");
async function records(path:string):Promise<ConversationRecord[]> {
  return (await readFile(path,"utf8")).trimEnd().split("\n").map(line=>JSON.parse(line));
}
async function received(runner:ReturnType<typeof createConversationRunner>,runId:string,text:string){
  return until(runner,runId,view=>view.status==="idle"&&view.messages.some(row=>row.type==="turn.user"&&row.message===text));
}
for(const change of ["instructions","tools","both"] as const)test(`restart updates only current ${change}, keeps old bytes and forwards only top-level policy`,async t=>{
  const model=modelFixture(t),f=await conversationFixture(t,{instructions:first,fixtureOperations:[declaration("old_tool")]});
  const {runId}=await send(f.runner,{text:"first"});await received(f.runner,runId,"first");
  const path=pathFor(f.recordDirectory,runId),before=await readFile(path);
  const oldInput=model.calls[0].native,options={...f.options,instructions:change==="tools"?first:second,
    fixtureOperations:change==="instructions"?f.options.fixtureOperations:[declaration("new_tool")]};
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const next=createConversationRunner(options);await next.listConversations();await next.rebuildConversationResults();
  assert.deepEqual(await readFile(path),before);assert.equal(model.calls.length,1);
  await send(next,{runId,text:"next"});await received(next,runId,"next");
  assert.deepEqual((await readFile(path)).subarray(0,before.length),before);
  const rows=await records(path),starts=rows.filter(row=>row.type==="turn.start");
  assert.deepEqual(starts.map(row=>row.instructions),[first,change==="tools"?undefined:second]);
  const input=model.calls[1].native; assert.equal(input.instructions,options.instructions);
  assert.deepEqual(input.tools.map(tool=>tool.name),[change==="instructions"?"fixture_old_tool":"fixture_new_tool"]);
  assert.deepEqual(input.input,[
    {role:"user",content:"first"},
    {type:"message",role:"assistant",id:(rows.find(row=>row.type==="turn.assistant") as {itemId:string}).itemId,status:"completed",content:[{type:"output_text",text:"Synthetic answer",annotations:[]}]},
    {role:"user",content:"next"},
  ]);
  assert.doesNotMatch(JSON.stringify(input.input),/stable policy/);
  const audits=model.chatRecords.filter(row=>row.event==="chat.request");
  assert.deepEqual(audits.map(row=>row.payload.instructionsSha256),[hash(first),hash(options.instructions)]);
  assert.deepEqual(audits.map(row=>row.payload.toolsSha256),[chatToolsSha256(oldInput.tools),chatToolsSha256(input.tools)]);
  assert.doesNotMatch(JSON.stringify(audits),/stable policy|old_tool|new_tool/);
});

test("instruction change survives failure without including any failed-turn content in the model",async t=>{
  const model=modelFixture(t),f=await conversationFixture(t,{instructions:first});
  const {runId}=await send(f.runner,{text:"completed input"});await received(f.runner,runId,"completed input");
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const runner=createConversationRunner({...f.options,instructions:second});
  model.reply=()=>model.calls.length===2?{status:"failed",error:{code:"TIMEOUT",message:"Synthetic"}}:answer();
  await send(runner,{runId,text:"failed input"});await received(runner,runId,"failed input");
  await send(runner,{runId,text:"latest input"});await received(runner,runId,"latest input");
  assert.equal(model.calls[2].native.instructions,second);
  assert.doesNotMatch(JSON.stringify(model.calls[2].native.input),/failed input/);
  assert.match(JSON.stringify(model.calls[2].native.input),/completed input/);
  const rows=await records(pathFor(f.recordDirectory,runId)),starts=rows.filter(row=>row.type==="turn.start");
  assert.deepEqual(starts.map(row=>row.instructions),[first,second,undefined]);
  const endings=rows.filter(row=>row.type==="turn.end");
  assert.deepEqual(endings.map(row=>row.status),["completed","failed","completed"]);
});

test("cold recovery retains a claimed instruction snapshot and only later consumes durable FIFO using current policy",async t=>{
  const model=modelFixture(t),f=await conversationFixture(t,{instructions:first});
  const {runId}=await send(f.runner,{text:"claimed"});await received(f.runner,runId,"claimed");
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const path=pathFor(f.recordDirectory,runId),rows=(await records(path)).slice(0,3);
  assert(rows[2].type==="turn.start"&&rows[2].instructions===first);
  rows.push({conversationId:runId,sequence:4,at:rows[1].at,type:"turn.user",message:"queued"});
  const prefix=rows.map(row=>JSON.stringify(row)+"\n").join("");await writeFile(path,prefix);
  const reopened=createConversationRunner({...f.options,instructions:second});
  await reopened.rebuildConversationResults();await stop(reopened,{runId});
  assert.equal(model.calls.length,1);
  const last=(await records(path)).at(-1);assert(last?.type==="turn.end"&&last.status==="failed"&&last.errorCode==="INTERRUPTED");
  await send(reopened,{runId,text:"new"});await received(reopened,runId,"new");
  assert((await readFile(path,"utf8")).startsWith(prefix));assert.equal(model.calls.length,3);
  assert.deepEqual(model.calls.slice(1).map(call=>call.native.instructions),[second,second]);
  assert.deepEqual(model.calls[1].native.input,[{role:"user",content:"queued"}]);
});

test("only an inactive FIFO claim can introduce revised instructions and old system rows are not readable",()=>{
  const state=new ConversationState("fixture"),base={conversationId:"fixture",at:"2026-01-01T00:00:00.000Z"};
  state.observe({...base,sequence:1,type:"conversation.info"});
  state.observe({...base,sequence:2,type:"turn.user",message:"A"});
  const claim={...base,sequence:3,type:"turn.start",turnSequence:2,instructions:first} as const;
  const missing={...base,sequence:3,type:"turn.start",turnSequence:2} as const;assert.throws(()=>state.fork().observe(missing));
  state.observe(claim);
  state.observe({...base,sequence:4,type:"turn.user",message:"B"});
  assert.throws(()=>state.fork().observe({...claim,sequence:5,turnSequence:4,instructions:second}));
  assert(!checkConversationRecord({...base,sequence:5,type:"system.message",message:second}));
  assert.equal(state.lastInstructions,first);
});

test("Job allocation, queries and rebuild never open Conversation payloads",async t=>{
  modelFixture(t);const f=await conversationFixture(t);let draws=0;
  t.mock.method(runIdEntropy,"bytes",()=>new Uint8Array(8).fill(draws++<2?0:1));
  const {runId}=await send(f.runner,{text:"A"});assert.equal(runId,"r00000000");await received(f.runner,runId,"A");
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const path=pathFor(f.recordDirectory,runId),original=await readFile(path),open=io.open;let opens=0;
  t.mock.method(io,"open",(...args:Parameters<typeof io.open>)=>{
    if(isRawConversationPath(args[0])){opens++;throw new Error("Job must not read Conversation");}
    return open(...args);
  });
  const jobs=createJobRunner(configuration(f.recordDirectory,f.ledgerFile)),summary=await jobs.run(job(async()=>{}));
  assert.equal(summary.status,"completed");assert("runId" in summary);assert.equal(summary.runId,runId);
  assert.deepEqual(await jobs.listRunResults(),[summary]);assert.equal((await jobs.listJobs())[0].runCount,1);
  assert.deepEqual(await jobs.getRunResult(runId),summary);
  assert((await runRecords(jobs,runId)).every(row=>"runId" in row));
  await jobs.rebuildJobResults();assert.deepEqual(await jobs.listRunResults(),[summary]);
  assert.equal(opens,0);assert.deepEqual(await readFile(path),original);
});
