/** The Responses transport relays exactly one supplied output per call. Runner owns all approvals. */
import assert from "node:assert/strict";
import test from "node:test";
import type { ChatInputItem } from "@lychee-tools/contract";
import { openChat, chatRequest, textItem, mockChatHttp, chatEvents, sumTool } from "./fixtures/chat.ts";
import { sse } from "./fixtures/http.ts";

for(const reason of [undefined,"","拒绝并说明 🦊"]) test(`host reason and business data survive exact native replay: ${JSON.stringify(reason)}`,async t=>{
  const wire=await mockChatHttp(t,()=>sse(...chatEvents([textItem()])));
  const inputs: ChatInputItem[]=[...chatRequest().input,
    {type:"function_call",id:"fc_x",call_id:"call_x",name:"sum",arguments:'{"type":"tool.decision","data":{"approved":true}}'},
    {type:"function_call_output",call_id:"call_x",output:JSON.stringify({status:"failed",result:{type:"approval",phase:"final",data:[false,null]},
      review:{decision:"reject",...(reason===undefined?{}:{reason})}})}];
  const result=await (await openChat(t, undefined, wire.credentials)).chat({...chatRequest(),input:inputs,tools:[sumTool]});
  assert.equal(result.status,"completed");
  assert.equal(wire.calls,1);assert.deepEqual(wire.requests[0].input,inputs);
  assert.equal(wire.requests[0].input.filter(item=>"type" in item&&item.type==="function_call_output").length,1);
});
