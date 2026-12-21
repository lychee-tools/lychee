import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { defineService, type AuditCallback, type ChatAuditEntry, type ChatModel, type ChatOutputItem } from "@lychee-tools/contract";
import { createConversationRunner } from "@lychee-tools/runner";

/** Offline example: the TypeScript types describe shape; Runner enforces bounds. */
export async function checkOperations(recordDirectory: string) {
  const invoked: number[] = [];
  const meter = defineService({
    description: "Double a small integer.",
    async createClient() {
      return { double({ value }: { value: number }) { invoked.push(value); return { doubled: 2 * value }; } };
    },
    operations: { double: {
      description: "Double the supplied integer.", kind: "read",
      inputSchema: { type: "object", properties: { value: { type: "integer", minimum: 1, maximum: 4 } },
        required: ["value"], additionalProperties: false },
      outputSchema: { type: "object", properties: { doubled: { type: "integer", maximum: 6 } },
        required: ["doubled"], additionalProperties: false },
    } },
  });
  const query = `
    const valid = await meter.double({ value: 2 });
    let invalidInput, invalidResult;
    try { await meter.double({ value: 0 }); } catch (e) { invalidInput = e.message; }
    try { await meter.double({ value: 4 }); } catch (e) { invalidResult = e.message; }
    return { valid, invalidInput, invalidResult };`;
  let sent = false;
  const chat = defineService({
    description: "Scripted offline model.",
    async createClient(audit: AuditCallback<ChatAuditEntry>): Promise<ChatModel> {
      return { async chat() {
        const callId = randomUUID();
        await audit({ event: "chat.request", payload: { callId } });
        const output: ChatOutputItem[] = sent
          ? [{ type: "message", id: "msg_done", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done.", annotations: [] }] }]
          : [{ type: "function_call", call_id: "query", name: "run_code", arguments: JSON.stringify({ title: "Check bounded inputs and results", code: query }) }];
        sent = true;
        await audit({ event: "chat.response", payload: { callId, status: "completed" } });
        return { status: "completed", output };
      } };
    },
  });
  const runner = createConversationRunner({ recordDirectory, instructions: "Use meter to double a small integer.", services: { chat, meter } });
  const conversation = await runner.createConversation();
  await conversation.sendMessage({ text: "Run the schema example." });
  let checked = false;
  for await (const record of conversation.subscribeRecords({ signal: AbortSignal.timeout(15_000) })) {
    if (record.type === "tool.response" && record.callId === "query") {
      assert.equal(record.status, "completed");
      const envelope = record.result;
      assert(envelope && typeof envelope === "object" && !Array.isArray(envelope));
      const value = envelope.value;
      assert(value && typeof value === "object" && !Array.isArray(value));
      assert.deepEqual(structuredClone(value.valid), { doubled: 4 });
      assert(typeof value.invalidInput === "string" && /invalid arguments/.test(value.invalidInput));
      assert(typeof value.invalidResult === "string" && /invalid result/.test(value.invalidResult));
      checked = true;
    }
    if (record.type === "turn.end") {
      assert.equal(record.status, "completed");
      break;
    }
  }
  assert(checked);
  assert.deepEqual(invoked, [2, 4]); // The invalid input never invokes the Service.
  console.log("Plain JSON Schema operation: valid result accepted, invalid input and result rejected");
}
