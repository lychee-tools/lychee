/** Convert native Responses items at the durable projection boundary, without granting tool execution. */
import { isProxy } from "node:util/types";
import type { JsonValue } from "@lychee-tools/contract";
import type { CapturedTool } from "./tools.ts";
import { conversationJson } from "./json.ts";
import { object } from "../value.ts";
import type { ConversationPayload, ToolArgumentAdmission } from "./state.ts";

function invalid(): never { throw new TypeError("Invalid completed Responses output."); }
function isNativeId(value: unknown): value is string { return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}(?![\s\S])/.test(value); }
export type CapturedChatResponse = { status: string | undefined; output: () => JsonValue };

export function captureChatResponse(result: unknown, reject: (cause: unknown) => never): Promise<CapturedChatResponse> {
  function capture(value: unknown): CapturedChatResponse {
    if (value === null || value === undefined || isProxy(value)) throw new TypeError("Invalid Chat response.");
    const field = Object.getOwnPropertyDescriptor(value, "status");
    if (field && !Object.hasOwn(field, "value")) throw new TypeError("Invalid Chat response status.");
    const rawStatus: unknown = field?.value;
    const status = typeof rawStatus === "string" ? rawStatus : undefined;
    if (status !== "completed") return { status, output: invalid };
    try {
      const field = Object.getOwnPropertyDescriptor(value, "output");
      const output = conversationJson(field && Object.hasOwn(field, "value") ? field.value : undefined, 100_000_000);
      return { status, output: () => output };
    } catch (cause) {
      // A missing or mismatched ACK takes precedence over invalid output.
      return { status, output: () => { throw cause; } };
    }
  }
  return Promise.prototype.then.call(result, capture, reject) as Promise<CapturedChatResponse>;
}

export function projectChatOutput(captured: JsonValue, tools: readonly CapturedTool[]) {
  if (!Array.isArray(captured) || !captured.length) invalid();
  const admissions = new Map<string, ToolArgumentAdmission>();
  const rows: ConversationPayload[] = [], failures: ConversationPayload[] = [];
  const ids = new Set<string>();
  for (const item of captured) {
    if (!object(item) || item.status !== undefined && item.status !== "completed") invalid();
    const itemId = item.id;
    if (itemId !== undefined) {
      if (!isNativeId(itemId) || ids.has(itemId)) invalid();
      ids.add(itemId);
    } else if (item.type !== "function_call") invalid();
    if (item.type === "message") {
      if (item.role !== "assistant" || !Array.isArray(item.content) || !item.content.length) invalid();
      const message = item.content.map(part => {
        if (!object(part) || part.type !== "output_text" || typeof part.text !== "string") invalid();
        return part.text;
      }).join("");
      // An item with no visible text is not a projection and does not break an approval group.
      if (message.trim()) rows.push({ type: "turn.assistant", message, itemId: itemId as string });
    } else if (item.type === "reasoning") {
      if (!Array.isArray(item.summary) || item.encrypted_content !== undefined && item.encrypted_content !== null && typeof item.encrypted_content !== "string") invalid();
      const summary = item.summary.map(part => {
        if (!object(part) || part.type !== "summary_text" || typeof part.text !== "string") invalid();
        return part.text;
      });
      rows.push({ type: "turn.reasoning", itemId: itemId as string, summary, encryptedContent: item.encrypted_content ?? null });
    } else if (item.type === "function_call") {
      const callId = item.call_id, tool = tools.find(tool => tool.name === item.name);
      if (!isNativeId(callId) || admissions.has(callId) || !tool || typeof item.arguments !== "string") invalid();
      let args: Record<string, JsonValue> = {}, issue: string | undefined;
      try {
        const parsed = conversationJson(JSON.parse(item.arguments), 100_000_000);
        if (!object(parsed)) throw new TypeError("object required");
        args = parsed;
      } catch { issue = "Tool arguments must be a valid JSON object."; }
      issue ??= tool.validateArguments.issue(args);
      admissions.set(callId, issue === undefined ? { status: "valid" } : { status: "invalid", message: issue });
      rows.push({ type: "tool.request", callId, ...(itemId === undefined ? {} : { itemId: itemId as string }), name: tool.name, kind: tool.kind, arguments: args });
      if (issue !== undefined) failures.push({ type: "tool.response", callId, status: "failed", result: { code: "INVALID_ARGUMENT", message: issue } });
    } else invalid();
  }
  if (!admissions.size && !rows.some(row => row.type === "turn.assistant" && !!row.message.trim())) invalid();
  return { rows: [...rows, ...failures], admissions };
}
