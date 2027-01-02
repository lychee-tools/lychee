/** Test client with an observable disposal side effect. Real buffering semantics live in the Jobs integration tests. */
import { randomUUID } from "node:crypto";
import { event, payload as auditPayload, text } from "./audit-events.ts";
import type { AuditCallback } from "@lychee-tools/contract";
export type MessageBuffer<M extends string> = { add(message: M): Promise<void>; [Symbol.asyncDispose](): Promise<void> };
export type MessageBus<M extends string> = { createMessageBuffer(options?: { audit?: AuditCallback }): MessageBuffer<M>; publish(client: MessageBuffer<M>): Promise<void> };
export function createMessageBus<const M extends string>({ handler }: { messageTypes: readonly M[]; handler(message: M): void | Promise<void> }): MessageBus<M> {
  return {
    createMessageBuffer({ audit } = {}) {
      const buffered: M[] = [];
      let disposal: Promise<void> | undefined;
      return {
        async add(message) {
          if (disposal) throw new Error("Fixture buffer closed");
          const callId = randomUUID();
          await audit?.({ event: "message.request", payload: { callId, message } });
          buffered.push(message);
          await audit?.({ event: "message.response", payload: { callId, message, outcome: "buffered" } });
        },
        [Symbol.asyncDispose]() { return disposal ??= Promise.resolve().then(async () => { for (const message of buffered) await handler(message); }); },
      };
    },
    publish(client) { return client[Symbol.asyncDispose](); },
  };
}
export const messageAudits = {
  "message.request": event("Started buffering a message.", auditPayload({ callId: text, message: text }, ["callId", "message"])),
  "message.response": event("Buffered a message.", auditPayload({ callId: text, message: text, outcome: { const: "buffered" } }, ["callId", "message", "outcome"])),
};
export function createMessageBufferService<M extends string>(bus: MessageBus<M>) {
  return { description: "Synthetic disposal observer", audits: messageAudits, async clientFactory(audit: AuditCallback) { return bus.createMessageBuffer({ audit }); } };
}
export function messageServices<M extends string>(bus: MessageBus<M>) { return { messageBuffer: createMessageBufferService(bus) }; }
