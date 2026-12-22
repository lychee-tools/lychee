/** Derive a result from durable terminal and registered, per-turn audit evidence. */
import { resultTimestamp } from "../result-fields.ts";
import { validateAudit } from "../audit-definitions.ts";
import { summarizeAudits } from "../summarize-audits.ts";
import type { CapturedAuditServices } from "../service-definitions.ts";
import type { AuditEntry } from "@lychee-tools/contract";
import type { ConversationRecord } from "./contracts.ts";
import type { ConversationRunResult } from "./types.ts";

export type TurnAudit = Readonly<{ source: string; entry: AuditEntry; previous?: TurnAudit }>;
export type TurnSummaryInput = Readonly<{
  startedAt: string;
  terminal: Extract<ConversationRecord, { type: "turn.end" }>;
  audit?: TurnAudit;
}>;

export async function summarizeTurn(services: CapturedAuditServices, turn: TurnSummaryInput): Promise<ConversationRunResult> {
  const sources = new Map<string, AuditEntry[]>();
  for (let audit = turn.audit; audit; audit = audit.previous) {
    validateAudit(Object.hasOwn(services, audit.source) ? services[audit.source].validateAudit : undefined, audit.entry, "INVALID_DATA");
    const rows = sources.get(audit.source);
    if (rows) rows.push(audit.entry);
    else sources.set(audit.source, [audit.entry]);
  }
  async function* entries(source: string) {
    const rows = sources.get(source);
    if (rows) for (let i = rows.length - 1; i >= 0; i--) yield rows[i];
  }
  const summary = await summarizeAudits(services, entries);
  const end = turn.terminal;
  return { type: "run.result", conversationId: end.conversationId, turnSequence: end.turnSequence,
    startedAt: resultTimestamp(turn.startedAt), endedAt: resultTimestamp(end.at), summary,
    ...(end.status === "failed" ? { status: end.status, errorCode: end.errorCode, errorMessage: end.errorMessage } : { status: end.status }),
  };
}
