/** Contract-only Chat double. Tests install an explicit script or fail closed. */
import { createService, type AuditCallback, type AuditEntryOf, type ChatModel } from "@lychee-tools/contract";
import { fingerprint } from "../../json.ts";
import { copyJson } from "../../value.ts";
import { summarizeChatAudit } from "./usage.ts";
import { event, number, payload, text } from "./audit-events.ts";

export const chatRequest = payload({ callId: text, provider: text, model: text, timeoutMs: number,
  instructionsSha256: text, toolsSha256: text }, ["callId", "provider", "model", "timeoutMs", "instructionsSha256", "toolsSha256"]);
export const tokenUsage = payload({ inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, reasoningTokens: number }, []);
const response = { callId: text, elapsedMs: number, tokenUsage };
export const chatSuccess = payload({ ...response, status: { enum: ["completed", "cancelled"] } }, ["callId", "elapsedMs", "status"]);
export const chatFailure = payload({ ...response, status: { enum: ["failed", "refused", "incomplete"] },
  error: payload({ code: text, message: text }, ["code", "message"]) }, ["callId", "elapsedMs", "status", "error"]);
const fixtureChatAudits = {
  "chat.request": event("Prepared a scripted model call.", chatRequest),
  "chat.response": event("Finished a scripted model call.", { anyOf: [chatSuccess, chatFailure] }),
};
export type FixtureChatAuditEntry = AuditEntryOf<typeof fixtureChatAudits>;
export const chatToolsSha256 = (tools: unknown) => fingerprint(copyJson(tools));
export const chatTesting: { create(audit: AuditCallback<FixtureChatAuditEntry>): Promise<ChatModel> } = {
  async create() { throw new Error("Missing synthetic Chat model fixture"); },
};
export function createChatService() {
  return createService({ description: "Synthetic conversation model", audits: fixtureChatAudits, summarizeAudit: summarizeChatAudit,
    clientFactory: (audit: AuditCallback<FixtureChatAuditEntry>) => chatTesting.create(audit) });
}
