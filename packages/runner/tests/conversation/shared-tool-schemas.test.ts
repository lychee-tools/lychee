/** Flat wire facts and execution contracts remain separate and closed. */
import assert from "node:assert/strict";
import test from "node:test";
import { Compile } from "typebox/compile";
import { checkConversationRecord, conversationRecordSchema } from "../../index.ts";
import { conversationToolResultSchema, toolDecisionCommandSchema } from "../../conversation/contracts.ts";
import { captureDecisionCommand } from "../../conversation/decision.ts";
const base={conversationId:"fixture",sequence:7,at:"2026-01-01T00:00:00.000Z"};

test("flat requests, decisions and responses are closed with independent native IDs",()=>{
  const request={...base,type:"tool.request",callId:"call_one",itemId:"fc_one",name:"lookup",kind:"write",arguments:{zero:-0}};
  const decision={...base,type:"tool.decision",callIds:["call_one"],decision:"approve"};
  const result={...base,type:"tool.response",callId:"call_one",status:"completed",result:false};
  for(const entry of [request,decision,result]){
    assert(checkConversationRecord(entry));
    for(const key of ["data","responseSequence","outputIndex","opaqueData"])assert(!checkConversationRecord({...entry,[key]:null}));
  }
  assert(!checkConversationRecord({...request,callId:"call_one|fc_one"}));
  assert(!checkConversationRecord({...decision,type:"approval.response"}));
  assert(!checkConversationRecord({...decision,callIds:["call_one","call_one"]}));
  assert(Object.isFrozen(conversationRecordSchema));
});

test("approval captures the ordered array and exact reason without an envelope or alias",()=>{
  const original={callIds:["call-one","call-two"],decision:"reject",reason:""};
  const command=captureDecisionCommand(original);
  assert(Object.isFrozen(command)&&Object.isFrozen(command.callIds)&&Object.isFrozen(toolDecisionCommandSchema));
  original.callIds.reverse();original.reason="changed";
  assert.deepEqual(structuredClone(command),{callIds:["call-one","call-two"],decision:"reject",reason:""});
  const absent=captureDecisionCommand({callIds:["call-one"],decision:"reject"});
  assert(!Object.hasOwn(absent,"reason"));
  for (const invalid of [{...original,data:{decision:"reject"}},{...original,sequence:8},{...original,type:"approval.response"}])
    assert.throws(()=>captureDecisionCommand(invalid));
});

test("tool implementation can return business success or failure but cannot assert host-specific skipped",()=>{
  const check=Compile(conversationToolResultSchema);
  assert.deepEqual([check.Check({status:"completed",result:false}),check.Check({status:"failed",result:null}),
    check.Check({status:"skipped",result:{code:"STOPPED"}}),check.Check({status:"failed",result:null,kind:"write"})],[true,true,false,false]);
  assert(checkConversationRecord({...base,type:"tool.response",callId:"call-one",status:"skipped",result:{code:"STOPPED"}}));
});
