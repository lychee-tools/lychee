/** Trust and durability of clock metadata at the FIFO claim boundary. */
import assert from "node:assert/strict";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createConversationRunner, conversationFixture, conversationRows, modelFixture, send, snapshot, until, answer } from "./fixtures.ts";
import { conversationTesting } from "../../conversation/runner.ts";
import { ConversationState } from "../../conversation/state.ts";
import { checkConversationRecord, RunnerError } from "../../index.ts";
import { clock } from "../../clock.ts";
import type { ConversationClock, ConversationTimeContext } from "../../index.ts";
const before="2026-07-02T06:59:59.000Z",after="2026-07-02T07:00:01.000Z";
const facts=(capturedAt=before):ConversationTimeContext=>({capturedAt,timeZone:"America/Los_Angeles",timeZoneSource:"site-business-configuration",
  inputLocalDate:"2026-07-01",capturedLocalDate:capturedAt===before?"2026-07-01":"2026-07-02"});
const clockData=(message:string)=>JSON.parse(message.slice(message.indexOf("\n")+1));
const filePath=(root:string,conversationId:string)=>join(root,"conversations",conversationId+".jsonl");

test("FIFO receive and claim times are distinct; read-only operations never sample the clock",async t=>{
  const model=modelFixture(t), captures:string[]=[];let now=before;
  t.mock.method(clock,"now",()=>now);
  const f=await conversationFixture(t,{clock:{capture(received){captures.push(received);return facts(now);}}});
  const handle=await f.runner.createConversation(),conversationId=handle.conversationId;
  await f.runner.listConversations();await handle.getSummary();await snapshot(f.runner,conversationId);await handle.stop();
  assert.equal(captures.length,0);
  const gate=Promise.withResolvers<void>(),entered=Promise.withResolvers<void>();t.after(()=>gate.resolve());
  model.reply=async()=>{if(model.calls.length===1){entered.resolve();await gate.promise;}return answer();};
  await handle.sendMessage({text:"A"});await entered.promise;
  await handle.sendMessage({text:"B: yesterday"});assert.equal(captures.length,1);
  now=after;gate.resolve();await until(f.runner,conversationId,v=>v.status==="idle"&&v.messages.length===4);
  await handle.sendMessage({text:"C"});await until(f.runner,conversationId,v=>v.status==="idle"&&v.messages.length===6);
  assert.deepEqual(captures,[before,before,after]);
  const rows=await conversationRows(f.recordDirectory,conversationId),starts=rows.filter(row=>row.type==="turn.start");
  assert.deepEqual(starts.map(row=>row.instructions),[f.options.instructions,undefined,undefined]);
  for(const [index,call] of model.calls.entries()){
    assert.equal(call.native.instructions,f.options.instructions);
    const developers=call.native.input.filter(row=>"role" in row&&row.role==="developer");
    assert.equal(developers.length,index+1);
    const last=developers.at(-1)!;assert("content" in last&&typeof last.content==="string"&&last.content.length<600);
    assert.deepEqual(clockData(last.content),{inputSequence:starts[index].turnSequence,inputReceivedAt:captures[index],...facts(index===0?before:after)});
    const next=call.native.input[call.native.input.indexOf(last)+1];assert("role" in next&&next.role==="user");
  }
  const audit=rows.filter(row=>row.type==="service.audit"&&row.service==="chat");
  assert.equal(audit.length,6);assert.doesNotMatch(JSON.stringify(audit),/yesterday|America\/Los_Angeles/);
  const path=filePath(f.recordDirectory,conversationId),bytes=await readFile(path);await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  let samples=0;const resumed=createConversationRunner({...f.options,clock:{capture(){samples++;return facts(after);}}});
  const existing=(await resumed.getConversation({conversationId:conversationId}))!;
  await existing.getSummary();await resumed.listConversations();await snapshot(resumed,conversationId);await resumed.rebuildConversationResults();await existing.stop();
  assert.equal(samples,0);assert.deepEqual(await readFile(path),bytes);
  await send(resumed,{runId:conversationId,text:"D"});await until(resumed,conversationId,v=>v.status==="idle"&&v.messages.length===8);
  assert.equal(samples,1);assert.deepEqual((await readFile(path)).subarray(0,bytes.length),bytes);
});

for (const claimed of [false,true]) test(`restart samples only queued and new inputs, not saved time on a claimed turn (${claimed})`,async t=>{
  const model=modelFixture(t),f=await conversationFixture(t,{clock:{capture:()=>facts()}});
  const {runId}=await send(f.runner,{text:"old"});await until(f.runner,runId,v=>v.status==="idle");
  await conversationTesting.releaseOwner(await realpath(f.recordDirectory));
  const path=filePath(f.recordDirectory,runId),lines=(await readFile(path,"utf8")).split("\n");
  const prefix=lines.slice(0,claimed?3:2).join("\n")+"\n";await writeFile(path,prefix);
  const samples:string[]=[];const runner=createConversationRunner({...f.options,instructions:"new stable",clock:{capture(received){samples.push(received);return facts(after);}}});
  await runner.rebuildConversationResults();const handle=(await runner.getConversation({conversationId:runId}))!;await handle.stop();
  assert.equal(samples.length,0);assert.equal(model.calls.length,1);
  if(claimed){const end=(await conversationRows(f.recordDirectory,runId)).at(-1);assert(end?.type==="turn.end"&&end.status==="failed"&&end.errorCode==="INTERRUPTED");}
  else assert.equal(await readFile(path,"utf8"),prefix);
  await send(runner,{runId,text:"new"});await until(runner,runId,v=>v.status==="idle"&&v.messages.some(m=>m.type==="turn.user"&&m.message==="new"));
  assert.equal(samples.length,claimed?1:2);assert((await readFile(path,"utf8")).startsWith(prefix));
  const starts=(await conversationRows(f.recordDirectory,runId)).filter(row=>row.type==="turn.start");
  assert.deepEqual(starts[0].time,claimed?facts(before):facts(after));assert.equal(model.calls.at(-1)!.native.instructions,"new stable");
});

test("separate time records, wrong claim association and impossible calendar dates are inadmissible",()=>{
  const state=new ConversationState("synthetic"),base={conversationId:"synthetic",at:before};
  state.observe({...base,sequence:1,type:"conversation.info"});
  state.observe({...base,sequence:2,type:"turn.user",message:"A"});
  const candidate: unknown = {...base,sequence:3,type:"turn.start",instructions:"stable",turnSequence:2,time:facts()};
  assert(checkConversationRecord(candidate) && candidate.type === "turn.start");
  assert.throws(()=>state.fork().observe({...candidate,turnSequence:1}));
  state.observe(candidate);
  assert.throws(()=>state.fork().observe({...candidate,sequence:4}));
  assert(!checkConversationRecord({...candidate,runId:"synthetic"}));
  assert(!checkConversationRecord({...candidate,time:{...facts(),inputLocalDate:"2026-02-30"}}));
  assert(!checkConversationRecord({...candidate,type:"developer.message",message:"forged"}));
  assert(!checkConversationRecord({...candidate,data:{}}));
});

for (const variant of ["throws", "async", "extra", "timestamp", "date", "missing", "source", "unknown", "oversized"] as const) test(`invalid trusted clock capture seals execution before claim: ${variant}`, async t => {
  const model = modelFixture(t), warning = Promise.withResolvers<void>(); t.mock.method(process, "emitWarning", () => warning.resolve());
  const f = await conversationFixture(t, { clock: { capture() {
    if (variant === "throws") throw new Error("synthetic clock failure");
    if (variant === "async") return Promise.resolve(facts()) as never;
    if (variant === "extra") return { ...facts(), message: "not a message injection interface" };
    if (variant === "timestamp") return { ...facts(), capturedAt: "not-a-date" };
    if (variant === "date") return { ...facts(), inputLocalDate: "2026-02-30" };
    if (variant === "missing") return { capturedAt: before } as never;
    if (variant === "source") return { ...facts(), timeZoneSource: "arbitrary instructions here" };
    if (variant === "unknown") return { ...facts(), timeZone: null };
    return { ...facts(), timeZoneSource: "x".repeat(5_000) };
  } } });
  const { runId } = await send(f.runner, { text: "accepted" }); await warning.promise; await conversationTesting.drain(await realpath(f.recordDirectory));
  assert.deepEqual((await conversationRows(f.recordDirectory, runId)).map(r => r.type), ["conversation.info", "turn.user"]);
  assert.equal(model.calls.length, 0);
  await assert.rejects(send(f.runner, { runId, text: "closed" }), e => RunnerError.is(e) && e.code === "IO_FAILED");
});


test("clock config captures only its function and rejects getters/proxies without invoking them", async t => {
  modelFixture(t); const f = await conversationFixture(t); let touches = 0;
  const trap = () => { touches++; throw new Error("must not run"); };
  for (const value of [undefined, {}, { capture: 1 }, { capture: new Proxy(trap, {}) },
    Object.defineProperty({}, "capture", { enumerable: true, get: trap }), new Proxy({ capture: trap }, { ownKeys: trap })]) {
    assert.throws(() => createConversationRunner({ ...f.options, clock: value as unknown as ConversationClock }), e => RunnerError.is(e) && e.code === "INVALID_ARGUMENT");
  }
  assert.equal(touches, 0);
  const configured = { capture: () => facts() }, runner = createConversationRunner({ ...f.options, clock: configured });
  configured.capture = () => assert.fail("original function is captured");
  const { runId } = await send(runner, { text: "A" }); await until(runner, runId, v => v.status === "idle");
});
