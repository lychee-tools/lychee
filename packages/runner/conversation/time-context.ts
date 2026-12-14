/** Serialize bounded clock facts as a host developer message, never as instructions supplied by an input or tool. */
import type { ConversationClock, ConversationTimeContext } from "./types.ts";
import { Compile } from "typebox/compile";
import { conversationTimeSchema } from "./contracts.ts";
import { conversationJson } from "./json.ts";
import { argument, nonempty, properties, timestamp } from "../value.ts";
const check = Compile(conversationTimeSchema);

function calendarDate(value: unknown): boolean {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}(?![\s\S])/.test(value)
    && timestamp(`${value}T00:00:00.000Z`);
}
export function captureTimeContext(clock: ConversationClock, receivedAt: string) {
  // Capture before inspecting, so getters/Proxies/hooks and asynchronous results cannot supply facts.
  const facts = properties(conversationJson(clock.capture(receivedAt), 4_096),
    ["capturedAt", "timeZone", "timeZoneSource", "inputLocalDate", "capturedLocalDate"]);
  argument(timestamp(facts.capturedAt));
  argument(nonempty(facts.timeZoneSource) && /^[a-z][a-z0-9-]{0,127}(?![\s\S])/.test(facts.timeZoneSource));
  if (facts.timeZone === null) {
    argument(facts.timeZoneSource === "unknown" && facts.inputLocalDate === null && facts.capturedLocalDate === null);
  } else {
    argument(nonempty(facts.timeZone) && /^[A-Za-z0-9_+./-]{1,128}(?![\s\S])/.test(facts.timeZone) && facts.timeZoneSource !== "unknown");
    argument(calendarDate(facts.inputLocalDate) && calendarDate(facts.capturedLocalDate));
  }
  argument(check.Check(facts));
  return facts;
}
export function timeContextText(facts: ConversationTimeContext, turnSequence: number, receivedAt: string): string {
  return "Current input time context (applies only to the following user message):\n" + JSON.stringify({
    inputSequence: turnSequence, inputReceivedAt: receivedAt, ...facts,
  });
}
