/** Test reducer for synthetic work calls and archived examples. Runner treats this payload as host-owned JSON. */
import { isDeepStrictEqual } from "node:util";
import type { AuditEntry } from "@lychee-tools/contract";

const tokenFields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const;
export type LlmTokenUsage = Partial<Record<typeof tokenFields[number], number>>;
export type LlmWebSearchUsage = { searchCalls: number; complete: boolean };
export function emptyLlmUsage() {
  return { tokenUsage: { requests: 0, incompleteRequests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    webSearchUsage: { searchCalls: 0, incompleteRequests: 0 } };
}
export type LlmUsageTotals = ReturnType<typeof emptyLlmUsage>;
export function addLlmUsage(to: LlmUsageTotals, from: LlmUsageTotals) {
  for (const field of ["requests", "incompleteRequests", ...tokenFields] as const) to.tokenUsage[field] = cumulative(to.tokenUsage[field] + from.tokenUsage[field]);
  for (const field of ["searchCalls", "incompleteRequests"] as const) to.webSearchUsage[field] = cumulative(to.webSearchUsage[field] + from.webSearchUsage[field]);
}
type Meter = { tokenUsage?: LlmTokenUsage; webSearchUsage?: LlmWebSearchUsage };
function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new TypeError("Invalid synthetic count");
  return value;
}
async function summarize(entries: AsyncIterable<AuditEntry>, service: "chat" | "llm") {
  const calls = new Map<string, { request?: AuditEntry["payload"]; response?: AuditEntry["payload"] }>();
  for await (const { event, payload } of entries) {
    if (event !== `${service}.request` && event !== `${service}.response`) continue;
    if (!payload || typeof payload.callId !== "string") throw new TypeError("Invalid synthetic call");
    const stage = event.endsWith(".request") ? "request" : "response";
    const pair = calls.get(payload.callId) ?? {};
    if (pair[stage] && !isDeepStrictEqual(pair[stage], payload)) throw new TypeError("Conflicting synthetic call");
    pair[stage] = payload; calls.set(payload.callId, pair);
  }
  const total = emptyLlmUsage();
  for (const { request, response } of calls.values()) {
    const operation = response?.operation ?? request?.operation;
    const metadata = (service === "chat" ? response : response?.metadata) as Meter | undefined;
    const tokens = metadata?.tokenUsage, web = metadata?.webSearchUsage;
    total.tokenUsage.requests++;
    if (!tokens || tokenFields.some(field => !Object.hasOwn(tokens, field))) total.tokenUsage.incompleteRequests++;
    for (const field of tokenFields) if (tokens && Object.hasOwn(tokens, field)) total.tokenUsage[field] = count(total.tokenUsage[field] + count(tokens[field]));
    if (tokens && Object.keys(tokens).some(key => !tokenFields.some(field => field === key))) throw new TypeError("Unknown synthetic token count");
    if (tokens && ((tokens.cacheReadTokens ?? 0) + (tokens.cacheWriteTokens ?? 0) > (tokens.inputTokens ?? 0)
      || (tokens.reasoningTokens ?? 0) > (tokens.outputTokens ?? 0))) throw new TypeError("Invalid synthetic token subsets");
    if (operation === "search") {
      if (!web?.complete) total.webSearchUsage.incompleteRequests++;
      if (web) total.webSearchUsage.searchCalls = count(total.webSearchUsage.searchCalls + count(web.searchCalls));
    } else if (web) throw new TypeError("Unexpected synthetic search usage");
  }
  return total;
}
export const summarizeLlmAudit = (entries: AsyncIterable<AuditEntry>) => summarize(entries, "llm");
export const summarizeChatAudit = (entries: AsyncIterable<AuditEntry>) => summarize(entries, "chat");

function cumulative(amount: number) {
  if (!Number.isSafeInteger(amount)) throw new TypeError("unsafe cumulative precision");
  return amount;
}

export async function summarizeStorageAudit(entries: AsyncIterable<AuditEntry>) {
  const prepared = new Map<unknown, unknown>(), outcomes = new Map<unknown, unknown>();
  for await (const { event, payload } of entries) {
    if (event === "storage.beforeCommit" && payload) prepared.set(payload.callId, payload.changed);
    if (event === "storage.afterTransaction" && payload) outcomes.set(payload.callId, payload.outcome);
  }
  let commits = 0;
  for (const [callId, outcome] of outcomes) {
    if (outcome === "committed" && prepared.get(callId) === false || outcome === "unchanged" && prepared.get(callId) === true) throw new TypeError("Contradictory synthetic commit");
    if (outcome === "committed") commits++;
  }
  return { writeStats: { commits } };
}
