/** Native function outputs preserve independent per-call statuses even after material serialization. */
import assert from "node:assert/strict";
import test from "node:test";
import type { ChatInputItem } from "@lychee-tools/contract";
import { sse } from "./fixtures/http.ts";
import { chatRequest, chatEvents, mockChatHttp, openChat, sumTool, textItem } from "./fixtures/chat.ts";

test("completed false, failed and skipped results retain native identities and exact review data",async t=>{
  const values=[
    {status:"completed",result:false,review:{decision:"approve",reason:""}},
    {status:"failed",result:{name:"Synthetic",message:"failed"},review:{decision:"approve",reason:""}},
    {status:"skipped",result:{code:"PREVIOUS_CALL_FAILED",failedCallId:"tool-2",message:"skipped"},review:{decision:"approve",reason:""}},
  ];
  const ids=["tool-1","tool-2","tool-3"];
  const replay: ChatInputItem[]=[...chatRequest().input,
    ...ids.map((call_id,index)=>({type:"function_call" as const, id:`fc_${index}`,call_id,name:"sum",arguments:"{}"})),
    ...ids.map((call_id,index)=>({type:"function_call_output" as const,call_id,output:JSON.stringify(values[index])}))];
  const snapshot=JSON.parse(JSON.stringify(replay));
  const wire=await mockChatHttp(t,()=>sse(...chatEvents([textItem()])));
  const result=await (await openChat(t, undefined, wire.credentials)).chat({...chatRequest(),input:snapshot,tools:[sumTool]});
  assert.equal(result.status,"completed");assert.deepEqual(wire.requests[0].input,replay);
  assert.equal(wire.calls,1);
  assert.deepEqual(replay.slice(-3).map(item=>{assert(item.type==="function_call_output"&&typeof item.output==="string");return JSON.parse(item.output);}),values);
});
