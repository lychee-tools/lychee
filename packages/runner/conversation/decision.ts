/** Structured decision command, captured before file admission. */
import { compileSchema } from "../compile-schema.ts";
import { toolDecisionCommandSchema, type ToolDecision, type ToolDecisionRecord } from "./contracts.ts";
import { argument, copyJson } from "../value.ts";

const check = compileSchema(toolDecisionCommandSchema);
export const sameCallIds = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((callId, index) => callId === right[index]);
export function captureDecisionCommand(value: unknown): ToolDecision {
  const captured: unknown = copyJson(value, "INVALID_ARGUMENT", "conversation.decide", { nodes: 100_000, depth: 128, bytes: 100_000_000 });
  argument(check.Check(captured));
  Object.freeze(captured.callIds);
  return Object.freeze(captured);
}

/** The discriminator is a Runner-owned record fact, not a command field. */
export function toToolDecisionRecord(decision: ToolDecision): ToolDecisionRecord {
  return { type: "tool.decision", callIds: decision.callIds, decision: decision.decision,
    ...(decision.reason === undefined ? {} : { reason: decision.reason }) };
}
