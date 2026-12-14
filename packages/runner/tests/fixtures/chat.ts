/** Contract-only Chat double. Tests install an explicit script or fail closed. */
import type { AuditCallback, ChatAuditEntry, ChatModel } from "@lychee-tools/contract";
import { fingerprint } from "../../json.ts";
import { copyJson } from "../../value.ts";
import { summarizeChatAudit, type LlmTokenUsage } from "./usage.ts";

type WithFixtureMetadata<E> = E extends { event: "chat.request"; payload: infer P } ? E & { payload: P & {
  provider: string; model: string; timeoutMs: number; instructionsSha256: string; toolsSha256: string;
} } : E extends { payload: infer P } ? E & { payload: P & { elapsedMs: number; tokenUsage?: LlmTokenUsage } } : never;
export type FixtureChatAuditEntry = WithFixtureMetadata<ChatAuditEntry>;
export const chatToolsSha256 = (tools: unknown) => fingerprint(copyJson(tools));
export const chatTesting: { create(audit: AuditCallback<FixtureChatAuditEntry>): Promise<ChatModel> } = {
  async create() { throw new Error("Missing synthetic Chat model fixture"); },
};
export function createChatService() {
  return { description: "Synthetic conversation model", summarizeAudit: summarizeChatAudit, createClient: (audit: AuditCallback<FixtureChatAuditEntry>) => chatTesting.create(audit) };
}
