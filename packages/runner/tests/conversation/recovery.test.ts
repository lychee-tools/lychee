import { readArguments } from "./fixtures.ts";
import { stringifyJson } from "../../json.ts";
import type { ConversationRecord } from "../../index.ts";
import { createConversationRunner, send, stop } from "./fixtures.ts";
/** Crash-prefix recovery repairs records, never replays old model/tool work, and keeps queries read-only. */
import assert from "node:assert/strict";
import { readFile, writeFile, realpath, mkdir, chmod, symlink } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createJobRunner } from "../../index.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { runIdEntropy } from "../../store/ids.ts";
import { answer, conversationFixture, modelFixture, noArguments, snapshot, until } from "./fixtures.ts";
import { code, configuration, job } from "../fixtures.ts";

const rawRecords=async(path:string):Promise<ConversationRecord[]> =>
  (await readFile(path,"utf8")).trimEnd().split("\n").map(line=>JSON.parse(line));

for(const boundary of ["received","claimed","request","response","partial-projection","one-result","final-response"] as const){
  test(`recovery at ${boundary} preserves only saved facts and never replays claimed work`,async t=>{
    const model=modelFixture(t);let executed=0;
    const f=await conversationFixture(t,{fixtureOperations:[{name:"lookup",description:"read",parameters:noArguments,resultSchema:{type:"number"},
      invoke(){executed++;return 5;}}]});
    model.reply=()=>model.calls.length===1?{status:"completed",output:[
      {type:"assistant.reasoning",opaqueData:{privateMarker:"opaque-secret"}},
      {type:"assistant.message",message:"Checking"},
      {type:"tool.request",callId:"call-a",data:readArguments("fixture.lookup", {})},
      {type:"tool.request",callId:"call-b",data:readArguments("fixture.lookup", {})},
    ]}:answer("Finished");
    const {runId}=await send(f.runner,{text:"A"});await until(f.runner,runId,v=>v.status==="idle"&&v.messages.filter(m=>m.type==="turn.assistant").length===2);
    assert.equal(executed,2);
    const path=join(f.recordDirectory,"conversations",`${runId}.jsonl`), text=await readFile(path,"utf8"), rows=await rawRecords(path);
    await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
    const index=boundary==="received"?rows.findIndex(r=>r.type==="turn.user")
      :boundary==="claimed"?rows.findIndex(r=>r.type==="turn.start")
      :boundary==="request"?rows.findIndex(r=>r.type==="service.audit"&&r.event==="chat.request")
      :boundary==="response"?rows.findIndex(r=>r.type==="service.audit"&&r.event==="chat.response")
      :boundary==="partial-projection"?rows.findIndex(r=>r.type==="turn.assistant")
      :boundary==="one-result"?rows.findIndex(r=>r.type==="tool.response")
      :rows.findLastIndex(r=>r.type==="service.audit"&&r.event==="chat.response");
    assert(index>0);
    const saved=text.trimEnd().split("\n").slice(0,index+1).join("\n")+"\n";
    await writeFile(path,saved+'{"incomplete": "unfinished',{mode:0o600});
    const reader=createConversationRunner(f.options), before=await readFile(path);
    await reader.rebuildConversationResults();await reader.listConversations();await snapshot(reader,runId);
    assert.deepEqual(await readFile(path),before);
    const priorCalls=model.calls.length, runner=createConversationRunner(f.options);
    await stop(runner,{runId});assert.equal(model.calls.length,priorCalls);
    const recovered=await rawRecords(path);
    assert((await readFile(path,"utf8")).startsWith(saved));assert.deepEqual(recovered.slice(0,index+1),rows.slice(0,index+1));
    if(boundary==="received"){
      assert.equal(recovered.length,index+1);assert.equal((await snapshot(runner,runId)).pendingInputs.length,1);
    }else{
      const end=recovered.at(-1);assert(end?.type==="turn.end"&&end.status==="failed"&&end.errorCode==="INTERRUPTED");
      const requests=recovered.filter(row=>row.type==="tool.request"), results=recovered.filter(row=>row.type==="tool.response");
      assert.equal(results.length,requests.length,"only already recorded tool requests are closed");
      assert.equal(results.filter(row=>row.status==="failed").length,boundary==="one-result"?1:0);
      for(const row of results.filter(row=>row.status==="failed"))assert.match(JSON.stringify(row.result),/RESULT_UNAVAILABLE/);
      if(boundary==="response"||boundary==="partial-projection")assert.equal(requests.length,0);
    }
    const once=await readFile(path);await stop(runner,{runId});assert.deepEqual(await readFile(path),once);
    await send(runner,{runId,text:"B"});await until(runner,runId,v=>v.status==="idle"&&v.messages.some(m=>m.type==="turn.user"&&m.message==="B"));
    assert.equal(executed,2);assert.equal(model.calls.length-priorCalls,boundary==="received"?2:1);
    if(boundary!=="received")assert.deepEqual(model.calls.at(-1)!.native.input,[{role:"user",content:"B"}]);
  });
}

test("a persisted stopped terminal survives cold stop without adding approval, audit or a second terminal",async t=>{
  const model=modelFixture(t), f=await conversationFixture(t);
  const entered=Promise.withResolvers<void>();
  model.reply=request=>new Promise(resolve=>{
    request.abortSignal!.addEventListener("abort",()=>resolve({status:"cancelled"}),{once:true});
    entered.resolve();
  });
  const {runId}=await send(f.runner,{text:"A"});await entered.promise;
  await stop(f.runner,{runId});await until(f.runner,runId,v=>v.status==="idle");
  const path=join(f.recordDirectory,"conversations",`${runId}.jsonl`), raw=await readFile(path);
  const rows=await rawRecords(path), end=rows.at(-1);
  assert(end?.type==="turn.end"&&end.status==="stopped");
  assert(!rows.some(row=>String(row.type)==="processing.stop"));
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const reopened=createConversationRunner(f.options);await stop(reopened,{runId});await reopened.listConversations();
  assert.deepEqual(await readFile(path),raw);assert.equal(model.calls.length,1);
});

for (const corruption of ["extra-projection-fields","closed-missing-projection","duplicate-claim","job-record","raw-json"] as const) test(`complete history corruption is not repaired: ${corruption}`,async t=>{
  const model=modelFixture(t),f=await conversationFixture(t),{runId}=await send(f.runner,{text:"A"});
  await until(f.runner,runId,v=>v.status==="idle"&&v.messages.length===2);
  const path=join(f.recordDirectory,"conversations",`${runId}.jsonl`), rows=await rawRecords(path);
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const answer=rows.find(row=>row.type==="turn.assistant"), start=rows.find(row=>row.type==="turn.start");
  assert(answer&&start);
  let patched: unknown[] = rows;
  if(corruption==="extra-projection-fields")patched=rows.map(row=>row===answer?{...row,opaqueData:{bad:true}}:row);
  if(corruption==="closed-missing-projection")patched=rows.filter(row=>row!==answer).map((row,i)=>({...row,sequence:i+1}));
  if(corruption==="duplicate-claim")patched=[...rows,{...start,sequence:rows.length+1}];
  if(corruption==="job-record")patched=[...rows,{runId,sequence:rows.length+1,at:rows[0].at,type:"job.start",jobId:"bad"}];
  const warnings:string[]=[];t.mock.method(process,"emitWarning",(warning:string|Error)=>{warnings.push(String(warning));});
  const raw=patched.map(row=>stringifyJson(row as ConversationRecord)+"\n").join("")+(corruption==="raw-json"?"not json\n":"");
  await writeFile(path,raw);const runner=createConversationRunner(f.options);
  await assert.rejects(runner.rebuildConversationResults(),code("INVALID_DATA"));
  await assert.rejects(snapshot(runner,runId),code("INVALID_DATA"));
  await assert.rejects(send(runner,{runId,text:"B"}),code("INVALID_DATA"));
  assert.equal(model.calls.length,1);assert.equal(await readFile(path,"utf8"),raw);
  const healthy=await runner.createConversation();await healthy.sendMessage({text:"Independent new target"});
  await until(runner,healthy.conversationId,v=>v.status==="idle"&&v.messages.length===2);
  await conversationTesting.drain(await realpath(f.recordDirectory));
  assert.equal(model.calls.length,2);assert.equal(await readFile(path,"utf8"),raw);assert.equal(warnings.length,1);
});

test("private file safety rejects bad permissions and managed-directory symlinks", async t => {
  modelFixture(t); const f = await conversationFixture(t);
  await mkdir(f.recordDirectory, { mode: 0o700 }); const outside = join(f.parent, "outside"); await mkdir(outside, { mode: 0o700 });
  await symlink(outside, join(f.recordDirectory, "conversations"));
  assert.deepEqual(await f.runner.listConversations(), []);
  await assert.rejects(f.runner.getConversation({ conversationId: "fixture" }), code("IO_FAILED"));
  await chmod(f.recordDirectory, 0o755); await assert.rejects(send(f.runner, { text: "A" }), code("IO_FAILED"));
});

test("Job and Conversation allocation keep separate identity namespaces without mixing histories", async t => {
  modelFixture(t); const f = await conversationFixture(t);
  let draws = 0; t.mock.method(runIdEntropy, "bytes", () => new Uint8Array(8).fill(draws++ < 2 ? 0 : 1));
  const jobs = createJobRunner(configuration(f.recordDirectory, f.ledgerFile));
  const first = await jobs.run(job(async () => {})); assert.ok("runId" in first); assert.equal(first.runId, "r00000000");
  const { runId } = await send(f.runner, { text: "A" }); assert.equal(runId, "r00000000");
  await until(f.runner, runId, v => v.status === "idle" && v.messages.length === 2);
  assert.equal((await jobs.listRunResults()).length, 1); assert.equal((await f.runner.listConversations()).length, 1);
  assert.equal((await jobs.getRunResult(runId))?.status, "completed");
});
