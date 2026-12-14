/** Run-local audit ownership and duplicate facts, independent of event names and native payloads. */
import { error } from "./errors.ts";
import { fingerprint } from "./json.ts";
import type { JsonValue } from "@lychee-tools/contract";
import { object } from "./value.ts";

type ServiceAuditRecord = { readonly service: string; readonly event: string; readonly payload?: unknown };
type Call = { owner: string; events: Map<string, string> };
function callIdOf({ payload }: ServiceAuditRecord): string | undefined {
  return object(payload) && Object.hasOwn(payload, "callId") && typeof payload.callId === "string" ? payload.callId : undefined;
}
export class FactsAccumulator {
  private calls = new Map<string, Call>();
  fork(): FactsAccumulator {
    const next = new FactsAccumulator();
    next.calls = new Map([...this.calls].map(([callId, call]) => [callId, { owner: call.owner, events: new Map(call.events) }]));
    return next;
  }
  hasCall(entry: ServiceAuditRecord): boolean {
    const callId = callIdOf(entry);
    return callId !== undefined && this.calls.get(callId)?.owner === entry.service;
  }
  /** Only called after JSON capture and envelope validation. */
  observe(entry: ServiceAuditRecord): void {
    const callId = callIdOf(entry);
    if (callId === undefined) return;
    const call = this.calls.get(callId);
    if (call && call.owner !== entry.service) throw error("INVALID_DATA", "facts");
    const digest = fingerprint(entry.payload as JsonValue);
    const prior = call?.events.get(entry.event);
    if (prior !== undefined) {
      if (prior !== digest) throw error("INVALID_DATA", "facts");
      return;
    }
    if (call) call.events.set(entry.event, digest);
    else this.calls.set(callId, { owner: entry.service, events: new Map([[entry.event, digest]]) });
  }
}
