/** Process ownership fixture: accepted native chat request then wait for the test to terminate the process. */
import { randomUUID } from "node:crypto";
import { RunnerError } from "../../index.ts";
import { chatToolsSha256 } from "../fixtures/chat.ts";
import { createHash } from "node:crypto";
import { chatTesting } from "../fixtures/chat.ts";
import { createConversationRunner, send } from "./fixtures.ts";

const [directory,mode]=process.argv.slice(2);
globalThis.fetch=async()=>{throw new Error("Network forbidden");};
chatTesting.create=async audit=>({
  async chat(request){
    await audit({event:"chat.request",payload:{callId:randomUUID(),provider:"fixture",model:"fixture",timeoutMs:300_000,
      instructionsSha256:createHash("sha256").update(request.instructions).digest("hex"),toolsSha256:chatToolsSha256(request.tools)}});
    process.send?.({type:"model"});
    return new Promise(()=>{});
  },async [Symbol.asyncDispose](){},
});
const runner=createConversationRunner({recordDirectory:directory,instructions:"Synthetic child",tools:[]});
if(mode==="hold"){
  process.on("message",async(input:{type:string;runId:string;text:string})=>{
    if(input.type==="send"){
      const result=await send(runner,{runId:input.runId,text:input.text});process.send?.({type:"queued",...result});
    }
  });
  const result=await send(runner,{text:"A"});process.send?.({type:"accepted",...result});
}else{
  try{await send(runner,{text:"conflict"});process.send?.({type:"unexpected"});}
  catch(cause){process.send?.({type:"rejected",code:RunnerError.is(cause)?cause.code:"unknown"});}
  process.disconnect?.();
}
