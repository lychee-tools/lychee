/** Pure metering of captured, owner-selected audit facts. No client or business payload validation. */
import type { LlmAuditEntry, LlmMetadata } from "./types.ts";
import type { SchemaValue } from "@lychee-tools/contract";
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import type { LlmChatAuditEntry } from "./chat/types.ts";
import { LlmCallError } from "./errors.ts";
import { checkChatTokenUsage, LlmUsageAccumulator, tokenUsageSchema, usageIssue, type LlmUsageTotals } from "./usage.ts";

const tokenUsageValidator = Compile(Type.Unsafe<SchemaValue<typeof tokenUsageSchema>>(tokenUsageSchema));

/** Shared by Job summaries and Conversation auxiliary metering; one-sided or unordered facts are allowed. */
export class LlmAuditUsageAccumulator {
  private usage = new LlmUsageAccumulator(false);
  fork(): LlmAuditUsageAccumulator {
    const next = new LlmAuditUsageAccumulator(); next.usage = this.usage.fork(); return next;
  }
  observe({ event, payload }: LlmAuditEntry): void {
    if (event !== "llm.request" && event !== "llm.response") return;
    const { operation, metadata }: { operation: string; metadata?: LlmMetadata } = payload;
    const issue = usageIssue(operation, metadata);
    if (issue) throw new TypeError(issue);
    this.usage.observe(event === "llm.request" ? "request" : "response", payload);
  }
  total(): LlmUsageTotals { return this.usage.total(); }
}
export async function summarizeLlmAudit(entries: AsyncIterable<LlmAuditEntry>): Promise<LlmUsageTotals> {
  const usage = new LlmAuditUsageAccumulator();
  for await (const entry of entries) usage.observe(entry);
  return usage.total();
}

export class ChatAuditAccumulator {
  private usage = new LlmUsageAccumulator();
  fork() { const next = new ChatAuditAccumulator(); next.usage = this.usage.fork(); return next; }
  observe(entry: LlmChatAuditEntry) {
    const { callId } = entry.payload;
    if (entry.event === "chat.request") this.usage.observe("request", { callId, operation: "chat" });
    else if (entry.event === "chat.response") {
      const { tokenUsage } = entry.payload;
      if (tokenUsage !== undefined && (!tokenUsageValidator.Check(tokenUsage) || !checkChatTokenUsage(tokenUsage))) {
        throw new LlmCallError("INVALID_OUTPUT", "Invalid Responses chat data.");
      }
      this.usage.observe("response", { callId, operation: "chat", metadata: { tokenUsage } });
    }
  }
  total() { return this.usage.total(); }
}
export async function summarizeChatAudit(entries: AsyncIterable<LlmChatAuditEntry>) {
  const usage = new ChatAuditAccumulator();
  for await (const entry of entries) usage.observe(entry);
  return usage.total();
}
