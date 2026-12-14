/** Flat wire validation plus current live-only execution evidence and exact approvals. */
import assert from "node:assert/strict";
import test from "node:test";
import { checkConversationRecord } from "../../index.ts";
import { ConversationState,type ConversationPayload,type ConversationObservation } from "../../conversation/state.ts";
import { code } from "../fixtures.ts";
const conversationId="fixture",at="2026-01-01T00:00:00.000Z";
const request=(callId:string,kind:"read"|"write"="write"):ConversationPayload=>({type:"tool.request",callId,name:"lookup",arguments:{id:callId},kind});
const decide=(callIds:string[],decision:"approve"|"reject"="approve"):ConversationPayload=>({type:"tool.decision",callIds,decision,reason:"literal\n😀"});
const start=(callId:string):ConversationPayload=>({type:"tool.start",callId});
const result=(callId:string,status:"completed"|"failed"="completed"):ConversationPayload=>({type:"tool.response",callId,status,result:false});
const skip=(callId:string,failedCallId:string):ConversationPayload=>({type:"tool.response",callId,status:"skipped",
  result:{code:"PREVIOUS_CALL_FAILED",failedCallId,message:"Earlier approved call failed"}});
function fixture(calls:ConversationPayload[]=["A","B","R","C","D"].map(key=>request(key,key==="R"?"read":"write")), invalidId?: string){
  const state=new ConversationState(conversationId);
  const row=(payload:ConversationPayload)=>{
    const value={...payload,conversationId,sequence:state.sequence+1,at};
    assert(checkConversationRecord(value));return value;
  };
  const push=(payload:ConversationPayload,options?:ConversationObservation)=>state.observe(row(payload),options);
  const reject=(payload:ConversationPayload,options?:ConversationObservation)=>assert.throws(()=>state.fork().observe(row(payload),options),code("INVALID_DATA"));
  push({type:"conversation.info"});push({type:"turn.user",message:"Synthetic"});push({type:"turn.start",turnSequence:2,instructions:"Synthetic"});
  push({type:"service.audit",service:"chat",event:"chat.request",payload:{callId:"model",provider:"fixture",model:"fixture",timeoutMs:1000,
    instructionsSha256:"a".repeat(64),toolsSha256:"b".repeat(64)}});
  push({type:"service.audit",service:"chat",event:"chat.response",payload:{callId:"model",status:"completed",elapsedMs:1}});
  for(const payload of calls)push(payload,payload.type==="tool.request"?
    {live:true,toolAdmissions:new Map([[payload.callId,payload.callId===invalidId?{status:"invalid",message:"schema failure"}:{status:"valid"}]])}:undefined);
  return {state,push,reject};
}
const live={live:true};
test("closed wire accepts ordered arrays and single-ID starts, not invitations or legacy group/progress events",()=>{
  const base={conversationId,at,sequence:10};
  assert(checkConversationRecord({...base,...start("A")}));
  for(const callIds of [["A"],["A","B"]])assert(checkConversationRecord({...base,...decide(callIds)}));
  for(const callIds of [[],["A","A"],[""],[" "],[null],"A"])assert(!checkConversationRecord({...base,type:"tool.decision",decision:"approve",callIds}));
  for(const type of ["approval.request","approval.response","tool.group.start","tool.claimed","processing.stop"])assert(!checkConversationRecord({...base,type,callIds:["A"]}));
  assert(!checkConversationRecord({...base,...start("A"),callIds:["A"]}));
});
test("decisions require original maximal ordered adjacency; starts and successful writes need live approval",()=>{
  const {state,push,reject}=fixture();assert.deepEqual(state.decisionGroupCallIds("A"),["A","B"]);assert.deepEqual(state.decisionGroupCallIds("C"),["C","D"]);
  for(const ids of [["B","A"],["A"],["A","R"],["A","B","C"],["C"],["A","missing"]])reject(decide(ids));
  reject(start("A"),live);reject(result("A"),live);
  push(decide(["A","B"]));assert.equal(state.decisionsByCallId.get("A"),state.decisionsByCallId.get("B"));reject(decide(["A","B"]));
  reject(start("B"),live);reject(result("A"),live);
  push(start("A"),live);push(result("A"),live);reject(result("A"),live);
  push(start("B"),live);push(result("B","failed"),live);
  push(start("R"),live);push(result("R"),live);
  push(decide(["C","D"],"reject"));reject(start("C"),live);reject(result("C"),live);
});
test("auxiliary evidence binds its audit callId without granting tool admission",()=>{
  const {push,reject}=fixture();
  const audit=(service:string, count=1):ConversationPayload=>({type:"service.audit",service,event:"counter.observed",
    payload:{callId:"evidence",count}});
  push(audit("counter"),live);
  push(audit("counter"),live);
  reject(audit("different-source"),live);
  reject(audit("counter",2),live);
  reject(start("A"),live);reject(result("A"),live);
  push(decide(["A","B"]));push(start("A"),live);push(result("A"),live);
});
test("previous-call skip requires an approved attempted predecessor and cannot overwrite a start",()=>{
  const {push,reject}=fixture();push(decide(["A","B"]));reject(skip("A","B"),live);
  push(start("A"),live);push(result("A","failed"),live);
  reject(skip("B","missing"),live);reject(skip("B","C"),live);push(skip("B","A"),live);reject(skip("B","A"),live);
  reject(skip("R","A"),live);push(start("R"),live);push(result("R"),live);push(decide(["C","D"]));
  reject(skip("C","A"),live);
  push(start("C"),live);push(result("C","failed"),live);
  push(start("D"),live);reject(skip("D","C"),live);
  reject({type:"tool.response",callId:"D",status:"skipped",result:{code:"STOPPED"}},live);
});
for (const kind of ["read", "write"] as const) test(`invalid live ${kind} cannot start or produce a completed response`,()=>{
  const {state,push,reject}=fixture([request("invalid",kind),request("next","read")],"invalid");
  assert.equal(state.decisionGroupCallIds("invalid"),undefined);
  reject(decide(["invalid"]),live);reject(start("invalid"),live);reject(result("invalid"),live);
  reject(start("next"),live);
  push({type:"tool.response",callId:"invalid",status:"failed",result:{code:"INVALID_ARGUMENT",message:"schema failure"}},live);
  reject(start("invalid"),live);reject(result("invalid"),live);
  push(start("next"),live);push(result("next"),live);
});
test("migrated historical success requires approval but does not invent a start",()=>{
  const {push,reject}=fixture();reject(result("A"));
  push(decide(["A","B"]));push(result("A","failed"));push(result("B"));
  push(result("R"));push(decide(["C","D"],"reject"));reject(result("C"));
});
for (const mode of ["migrated without start", "live with start"] as const) test(`approved INVALID_ARGUMENT is a business result: ${mode}`,()=>{
  const {state,push,reject}=fixture([request("tool1"),request("tool2")]);
  const failed=(callId:string):ConversationPayload=>({type:"tool.response",callId,status:"failed",
    result:{code:"INVALID_ARGUMENT",message:"domain failure after approval"}});
  push(decide(["tool1","tool2"]));
  reject(failed("tool2")); // A business failure still closes calls in order.
  reject(failed("tool1"),live); // New execution must record a start.
  if(mode==="live with start")push(start("tool1"),live);
  push(failed("tool1"),mode==="live with start"?live:undefined);
  assert.deepEqual(state.decisionGroupCallIds("tool1"),["tool1","tool2"]);
  assert.deepEqual(state.decisionGroupCallIds("tool2"),["tool1","tool2"]);
  if(mode==="live with start")push(start("tool2"),live);
  push(result("tool2"),mode==="live with start"?live:undefined);
  const replay=state.chatInputItems().find(item=>"type" in item&&item.type==="function_call_output"&&item.call_id==="tool1");
  assert(replay && "output" in replay && typeof replay.output==="string");
  assert.deepEqual(JSON.parse(replay.output),{status:"failed",result:{code:"INVALID_ARGUMENT",message:"domain failure after approval"},
    review:{decision:"approve",reason:"literal\n😀"}});
});
test("immediate invalid arguments, read requests and other output split groups for replay",()=>{
  const {push,state}=fixture([request("A"),request("B"),request("bad"),request("C"),request("R","read"),request("D"),
    {type:"turn.assistant",message:"separate"},request("E")]);
  push({type:"tool.response",callId:"bad",status:"failed",result:{code:"INVALID_ARGUMENT",message:"schema failure"}});
  assert.deepEqual(["A","C","D","E"].map(key=>state.decisionGroupCallIds(key)),[["A","B"],["C"],["D"],["E"]]);
  assert.equal(state.decisionGroupCallIds("bad"),undefined);assert.equal(state.decisionGroupCallIds("R"),undefined);
});
