/** Synthetic lookup client. Explicit fixtures control the observed request and response. */
import { randomUUID } from "node:crypto";
import { event, number, object, payload as auditPayload, text } from "./audit-events.ts";
import type { AuditCallback } from "@lychee-tools/contract";
import { fakeClient } from "./disposable.ts";

export type GmailMessage = { thread_id: string; message_id: string; subject: string; from: string; to: string; date: string; text: string };
export interface GmailClient {
  search(request: { query: string }): Promise<Omit<GmailMessage, "text">[]>;
  thread(request: { thread_id: string }): Promise<GmailMessage[]>;
  [Symbol.asyncDispose](): Promise<void>;
}
export type GmailAuditEntry = { event: "gmail.request" | "gmail.response"; payload: { callId: string; operation: "search" | "thread"; account: string; request?: object; response?: object; metadata?: object } };
export type GmailClientOptions = { audit?: AuditCallback<GmailAuditEntry> };
export const gmailClient: { create(account: string, options?: GmailClientOptions): GmailClient } = { create(account, { audit } = {}) {
  async function invalid(operation: "search" | "thread"): Promise<never> {
    const error = Object.assign(new Error("Synthetic invalid lookup"), { code: "INVALID_REQUEST" });
    await audit?.({ event: "gmail.response", payload: { callId: randomUUID(), account, operation,
      response: { status: "failed", error: { code: error.code } }, metadata: { elapsedMs: 0 } } });
    throw error;
  }
  return fakeClient({ search: () => invalid("search"), thread: () => invalid("thread") });
} };
const gmailCall = { callId: text, account: text, operation: { enum: ["search", "thread"] } } as const;
const gmailAudits = {
  "gmail.request": event("Prepared a synthetic mailbox lookup.", auditPayload({ ...gmailCall, request: object }, ["callId", "account", "operation"])),
  "gmail.response": event("Finished a synthetic mailbox lookup.",
    auditPayload({ ...gmailCall, request: object, response: object, metadata: auditPayload({ elapsedMs: number }, ["elapsedMs"]) }, ["callId", "account", "operation", "response"])),
};
export function createGmailService(account: string) {
  return { description: "Synthetic archive lookup", audits: gmailAudits, async clientFactory(audit: AuditCallback<GmailAuditEntry>) { return gmailClient.create(account, { audit }); } };
}
