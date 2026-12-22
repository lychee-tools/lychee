/** Native chat audit evidence extends the shared Responses call protocol. */
import type { AuditEntryOf, ChatAuditEntry } from "@lychee-tools/contract";
import type { chatAudits } from "./audits.ts";

type ExtendsChatAudit<Entry extends ChatAuditEntry> = Entry;
export type LlmChatAuditEntry = ExtendsChatAudit<AuditEntryOf<typeof chatAudits>>;
export type { ChatError, ChatModel, ChatOutputItem, ChatRequest, ChatResult } from "@lychee-tools/contract";
