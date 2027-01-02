/** Dedicated Responses chat Service. No credential work until an audited request is sent. */
import { createHash, randomUUID } from "node:crypto";
import { isProxy } from "node:util/types";
import { createService } from "@lychee-tools/contract";
import { responseJsonLimits } from "../limits.ts";
import { LlmCallError, publicError } from "../errors.ts";
import { PiClient } from "../pi/client.ts";
import { captureServiceOptions, type ModelSettings } from "../pi/settings.ts";
import type { LlmServiceOptions } from "../service-options.ts";
import { captureAbortSignal, isAborted, onAbort } from "../request-abort.ts";
import { clientLifetime } from "../lifecycle.ts";
import { validTokenUsage } from "../usage.ts";
import { summarizeChatAudit } from "../summarize-audit.ts";
import type { LlmErrorCode } from "../types.ts";
import { captureChatBody, captureChatJson, chatToolEntries, isResponseItemId } from "./input.ts";
import { sendChat } from "./send.ts";
import { projectStrictParameters } from "../strict-schema.ts";
import type { LlmChatAuditEntry, ChatOutputItem, ChatRequest, ChatResult } from "./types.ts";
import { chatToolsSha256 } from "./tool-digest.ts";
import { chatAudits } from "./audits.ts";

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function invalid(code: "INVALID_REQUEST" | "INVALID_OUTPUT"): never { throw new LlmCallError(code, "Invalid Responses chat data."); }

function captureRequest(request: ChatRequest, settings: ModelSettings) {
  if (!object(request) || isProxy(request) || ![Object.prototype, null].includes(Object.getPrototypeOf(request))) invalid("INVALID_REQUEST");
  const fields = Object.getOwnPropertyDescriptors(request);
  if (Reflect.ownKeys(fields).some(key => typeof key !== "string" || !["instructions", "input", "tools", "signal"].includes(key)
    || !fields[key].enumerable || !Object.hasOwn(fields[key], "value"))) invalid("INVALID_REQUEST");
  const tools = chatToolEntries(fields.tools?.value), names = new Set<string>();
  const body = captureChatBody({ reasoning: { effort: settings.reasoning, summary: "auto" }, tool_choice: tools.length ? "auto" : "none",
    parallel_tool_calls: true, include: ["reasoning.encrypted_content"], stream: true, store: false,
    model: settings.model, instructions: fields.instructions?.value, input: fields.input?.value }, tools, tool => {
    if (!object(tool) || tool.type !== "function" || typeof tool.name !== "string" || !/^[a-zA-Z0-9_-]{1,64}(?![\s\S])/.test(tool.name)
      || names.has(tool.name) || tool.strict !== undefined && typeof tool.strict !== "boolean" || !object(tool.parameters)) invalid("INVALID_REQUEST");
    names.add(tool.name);
    const parameters = projectStrictParameters(tool.parameters);
    if (parameters) return { ...tool, parameters, strict: true };
    const nonStrict = { ...tool };
    delete nonStrict.strict;
    return nonStrict;
  });
  if (typeof body.instructions !== "string" || !body.instructions.trim() || !Array.isArray(body.input) || !body.input.length) invalid("INVALID_REQUEST");
  return { body, instructions: body.instructions, input: body.input, signal: captureAbortSignal(fields.signal?.value) };
}
function decodeItems(values: unknown[], input: readonly unknown[]): ChatOutputItem[] {
  const items = new Set<string>(), calls = new Set<string>();
  for (const value of input) if (object(value)) {
    if (typeof value.id === "string") items.add(value.id);
    if (value.type === "function_call" && typeof value.call_id === "string") calls.add(value.call_id);
  }
  return values.map(value => {
    const item = captureChatJson(value, "INVALID_OUTPUT", responseJsonLimits.output);
    if (!object(item) || item.status !== undefined && item.status !== "completed") invalid("INVALID_OUTPUT");
    if (item.id !== undefined) {
      if (!isResponseItemId(item.id) || items.has(item.id)) invalid("INVALID_OUTPUT");
      items.add(item.id);
    } else if (item.type !== "function_call") invalid("INVALID_OUTPUT");
    switch (item.type) {
      case "message": {
        if (item.role !== "assistant" || !Array.isArray(item.content) || !item.content.length
          || !item.content.every(part => object(part) && part.type === "output_text" && typeof part.text === "string")) invalid("INVALID_OUTPUT");
        return { ...item, status: "completed", content: item.content.map(part => ({ annotations: [], ...(part as object) })) } as unknown as ChatOutputItem;
      }
      case "reasoning":
        if (!Array.isArray(item.summary) || !item.summary.every(part => object(part) && part.type === "summary_text" && typeof part.text === "string")
          || item.encrypted_content !== undefined && item.encrypted_content !== null && typeof item.encrypted_content !== "string") invalid("INVALID_OUTPUT");
        return item as unknown as ChatOutputItem;
      case "function_call":
        if (!isResponseItemId(item.call_id) || calls.has(item.call_id) || typeof item.name !== "string" || typeof item.arguments !== "string") invalid("INVALID_OUTPUT");
        calls.add(item.call_id); return item as unknown as ChatOutputItem;
      default: return invalid("INVALID_OUTPUT");
    }
  });
}
/** The failing metadata entry is detached from the audit callback and safe to retain. */
export class ChatAuditError extends Error {
  readonly code = "AUDIT_FAILED";
  readonly entry: LlmChatAuditEntry;
  constructor(entry: LlmChatAuditEntry, cause: unknown) {
    super(`Chat audit ${entry.event} failed.`, { cause });
    this.entry = entry;
  }
}
export function createChatService(options: LlmServiceOptions) {
  if (arguments.length !== 1) throw new TypeError("Chat Service requires one options object with credentials, model and timeoutMs.");
  const { credentials, settings, timeoutMs } = captureServiceOptions(options);
  return createService({ description: "Execute an audited Responses model request with explicit tool declarations.", audits: chatAudits, summarizeAudit: summarizeChatAudit, async clientFactory(audit) {
    if (typeof audit !== "function" || isProxy(audit)) throw new TypeError("Chat Service requires an audit callback.");
    const auditSignal = captureAbortSignal(audit.signal);
    if (!auditSignal) throw new TypeError("Audit requires an AbortSignal.");
    const { track, observe, dispose } = clientLifetime();
    const client = new PiClient(credentials, settings, observe);
    async function save(entry: LlmChatAuditEntry): Promise<void> {
      try { await audit(structuredClone(entry)); } catch (cause) { throw new ChatAuditError(entry, cause); }
    }
    async function perform(request: ChatRequest, argumentCount: number): Promise<ChatResult> {
      const started = performance.now(), callId = randomUUID();
      const elapsedMs = () => Math.max(0, Math.round(performance.now()-started));
      const cancelled = async (): Promise<ChatResult> => {
        await save({ event: "chat.response", payload: { callId, elapsedMs: elapsedMs(), status: "cancelled" } });
        return { status: "failed", error: publicError("TRANSPORT", "chat") };
      };
      let captured: ReturnType<typeof captureRequest>;
      try {
        if (argumentCount !== 1) invalid("INVALID_REQUEST");
        captured = captureRequest(request, settings);
      } catch (cause) {
        const error = publicError(cause instanceof LlmCallError ? cause.code : "INVALID_REQUEST", "chat");
        await save({ event: "chat.response", payload: { callId, elapsedMs: elapsedMs(), status: "failed", error } });
        return { status: "failed", error };
      }
      const { body, signal, instructions, input } = captured;
      let callerCancelled = false;
      const unlisten = onAbort(signal, () => {
        // Latch genuine cancellation so a later scope fault cannot reclassify it at the ACK gate.
        if (!isAborted(auditSignal)) callerCancelled = true;
      });
      try {
        if (callerCancelled) return cancelled();
        await save({ event: "chat.request", payload: { callId, provider: settings.provider, model: settings.model, timeoutMs,
          instructionsSha256: createHash("sha256").update(instructions).digest("hex"), toolsSha256: chatToolsSha256(body.tools) } });
      } finally { unlisten(); }
      if (callerCancelled) return cancelled();
      let reply;
      try {
        const prepared = client.prepareResponse(body, values => decodeItems(values, input));
        reply = await sendChat(prepared, timeoutMs, signal, observe, auditSignal);
      } catch (cause) {
        const error = publicError(cause instanceof LlmCallError ? cause.code : "TRANSPORT", "chat");
        await save({ event: "chat.response", payload: { callId, elapsedMs: elapsedMs(), status: "failed", error } });
        return { status: "failed", error };
      }
      const usage = reply.tokenUsage;
      const base = { callId, elapsedMs: elapsedMs(), ...(validTokenUsage(usage) ? { tokenUsage: usage } : {}) };
      if (reply.status === "cancelled") {
        await save({ event: "chat.response", payload: { ...base, status: "cancelled" } });
        return { status: "failed", error: publicError("TRANSPORT", "chat") };
      }
      if (reply.status === "completed") {
        await save({ event: "chat.response", payload: { ...base, status: "completed" } });
        return { status: "completed", output: reply.output };
      }
      const { status } = reply;
      const error = publicError(status === "refused" ? "REFUSED" : status === "incomplete" ? "INCOMPLETE" : reply.error.code as LlmErrorCode, "chat");
      await save({ event: "chat.response", payload: { ...base, status, error } });
      return { status, error };
    }
    return Object.freeze({ chat(request: ChatRequest) { return track(() => perform(request, arguments.length)); }, [Symbol.asyncDispose]: dispose });
  } });
}
