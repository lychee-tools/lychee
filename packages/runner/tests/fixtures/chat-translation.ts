import type { JSONSchema7 } from "json-schema";
/** Synthetic model callback bridge shared by isolated Runner and Web tests. */
import { randomUUID } from "node:crypto";
import { type ChatError, type ChatFunctionTool, type ChatInputItem, type ChatOutputItem, type ChatRequest, type JsonValue } from "@lychee-tools/contract";
import { copyJson } from "../../value.ts";

/** Test scenarios describe business intent; the fake model boundary is always native Responses.
 * The native request is also retained for assertions on the exact transmitted SDK shape. */
export type ScenarioToolCall = { type: "tool.request"; callId: string; itemId?: string; data: { name: string; arguments: Record<string, JsonValue> } };
export type ScenarioToolResult = { type: "tool.response"; callId: string; data: { status: "completed" | "failed" | "skipped"; result: JsonValue } };
export type ScenarioReview = { type: "approval.response"; callIds: string[]; data: { decision: "approve" | "reject"; reason?: string } };
type TextKind = "system.message" | "developer.message" | "user.message";
type TextMessage = { [K in TextKind]: { type: K; message: string } }[TextKind];
export type ScenarioOutput = { type: "assistant.message"; message: string } | { type: "assistant.reasoning"; opaqueData: JsonValue } | ScenarioToolCall;
export type ScenarioMessage = TextMessage | ScenarioOutput | ScenarioToolResult | ScenarioReview;
export type ScenarioRequest = { native: ChatRequest; messages: readonly ScenarioMessage[];
  tools: readonly { name: string; description: string; parameters: JSONSchema7 }[]; abortSignal?: AbortSignal };
export type ScenarioReply = { status: "completed"; output: readonly ScenarioOutput[] } | { status: "cancelled" }
  | { status: "failed" | "refused" | "incomplete"; error: ChatError };

function fixtureTool({ name, description, parameters }: ChatFunctionTool): ScenarioRequest["tools"][number] {
  return { name, description: description ?? "synthetic", parameters: parameters as JSONSchema7 };
}

function fixtureMessages(instructions: string, input: readonly ChatInputItem[]): ScenarioMessage[] {
  const messages: ScenarioMessage[] = [{ type: "system.message", message: instructions }];
  for (const item of input) {
    if (item.type === "function_call") {
      messages.push({ type: "tool.request", callId: item.call_id, data: { name: item.name, arguments: JSON.parse(item.arguments) } });
    } else if (item.type === "function_call_output" && typeof item.output === "string" && typeof item.call_id === "string") {
      const { review, ...data } = JSON.parse(item.output);
      if (review) messages.push({ type: "approval.response", callIds: [item.call_id], data: review });
      messages.push({ type: "tool.response", callId: item.call_id, data });
    } else if (item.type === "reasoning") {
      messages.push({ type: "assistant.reasoning", opaqueData: { provider: "synthetic", kind: "reasoning", value: copyJson(item) } });
    } else if ("role" in item && "content" in item) {
      if (item.role === "assistant") {
        const message = typeof item.content === "string" ? item.content : item.content.map(part => "text" in part ? part.text : "").join("");
        messages.push({ type: "assistant.message", message });
      } else if (typeof item.content === "string") messages.push({ type: item.role === "developer" ? "developer.message" : "user.message", message: item.content });
    }
  }
  return messages;
}

export function transcript(input: ChatRequest): ScenarioRequest {
  return { native: input, messages: fixtureMessages(input.instructions, input.input), tools: input.tools.map(fixtureTool), abortSignal: input.signal };
}
export function fixtureOutput(items: Extract<ScenarioReply, { status: "completed" }>["output"]): ChatOutputItem[] {
  return items.map(row => {
    if (row.type === "assistant.message") return { type: "message", id: `msg_${randomUUID()}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: row.message, annotations: [] }] };
    if (row.type === "assistant.reasoning") return { type: "reasoning", id: `rs_${randomUUID()}`, summary: [], encrypted_content: null };
    return { type: "function_call", call_id: row.callId, ...(row.itemId === undefined ? {} : { id: row.itemId }),
      name: row.data.name, arguments: JSON.stringify(row.data.arguments) };
  });
}
