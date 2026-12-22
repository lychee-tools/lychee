/** Optional pure metering rules for validated native audit facts, independent of clients and persistence. */
import { Type } from "typebox";
import type { SchemaValue } from "@lychee-tools/contract";
import { Compile } from "typebox/compile";
import type { LlmMetadata } from "./types.ts";

const count = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const closed = { additionalProperties: false } as const;
function freezeSchema<T extends object>(schema: T): T {
  for (const value of Object.values(schema)) {
    if (value !== null && typeof value === "object" && !Object.isFrozen(value)) freezeSchema(value);
  }
  return Object.freeze(schema);
}
export const tokenUsageSchema = freezeSchema({
  type: "object", description: "Observed token counts, possibly present on unsuccessful calls. Omission means unknown, not zero.",
  required: ["inputTokens", "outputTokens"], properties: {
    inputTokens: { ...count, description: "Total input tokens, including cache reads and writes." },
    outputTokens: { ...count, description: "Total output tokens, including reasoning tokens." },
    cacheReadTokens: { ...count, description: "Input tokens read from cache, if measured." },
    cacheWriteTokens: { ...count, description: "Input tokens written to cache, if measured." },
    reasoningTokens: { ...count, description: "Output reasoning tokens, if measured." },
  }, ...closed,
} as const);
export type TokenUsage = SchemaValue<typeof tokenUsageSchema>;
const tokenMetrics = Object.freeze(["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const);

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
/** Check token relationships without treating missing metrics as measured zero. */
export function checkChatTokenUsage(tokens: TokenUsage | undefined): boolean {
  return tokens === undefined || (nonnegativeInteger(tokens?.inputTokens) && nonnegativeInteger(tokens.outputTokens)
    && tokenMetrics.every(key => tokens[key] === undefined || nonnegativeInteger(tokens[key]))
    && (tokens.cacheReadTokens ?? 0) + (tokens.cacheWriteTokens ?? 0) <= tokens.inputTokens
    && (tokens.reasoningTokens ?? 0) <= tokens.outputTokens && Number.isSafeInteger(tokens.inputTokens + tokens.outputTokens));
}
/** Local usage relationships shared by native producers and reducers. */
export function usageIssue(operation: string, metadata?: Pick<LlmMetadata, "tokenUsage" | "webSearchUsage">): string | undefined {
  const tokens = metadata?.tokenUsage, search = metadata?.webSearchUsage;
  if (!checkChatTokenUsage(tokens)) return "Invalid model token usage.";
  if (search !== undefined && (!nonnegativeInteger(search?.searchCalls)
    || operation !== "search" && (search.searchCalls !== 0 || !search.complete))) return "Invalid model search usage.";
}

/** Structural schema of a published Service usage summary. */
export const llmUsageTotalsSchema = freezeSchema({ type: "object", required: ["tokenUsage", "webSearchUsage"], properties: {
  tokenUsage: { type: "object", required: ["requests", "incompleteRequests", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"], properties: { requests: count, incompleteRequests: count, inputTokens: count, outputTokens: count,
    cacheReadTokens: count, cacheWriteTokens: count, reasoningTokens: count }, ...closed },
  webSearchUsage: { type: "object", required: ["searchCalls", "incompleteRequests"], properties: { searchCalls: count, incompleteRequests: count }, ...closed },
}, ...closed } as const);
export type LlmUsageTotals = SchemaValue<typeof llmUsageTotalsSchema>;
const usageTotals = Compile(Type.Unsafe<LlmUsageTotals>(llmUsageTotalsSchema));

/** Validate a published Service summary's shape and cross-field relationships. */
export function checkLlmUsageTotals(value: unknown): value is LlmUsageTotals {
  if (!usageTotals.Check(value)) return false;
  const { tokenUsage: t, webSearchUsage: s } = value;
  return checkChatTokenUsage(t) && t.incompleteRequests <= t.requests && s.incompleteRequests <= t.requests
    && (t.requests > 0 || Object.values(t).every(n => n === 0) && s.searchCalls === 0);
}
type Tokens = Partial<Record<typeof tokenMetrics[number], number>>;
type Search = { searchCalls: number; complete: boolean };
type UsageFact = { callId: string; operation: string; metadata?: { tokenUsage?: Tokens; webSearchUsage?: Search } };
function zeroUsageTotals(): LlmUsageTotals {
  return { tokenUsage: { requests: 0, incompleteRequests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }, webSearchUsage: { searchCalls: 0, incompleteRequests: 0 } };
}
function valid(ok: unknown): asserts ok { if (!ok) throw new TypeError("Invalid model usage facts or unsafe cumulative precision."); }
function sum(a: number, b: number): number { const n = a + b; valid(Number.isSafeInteger(n) && n >= 0); return n; }
type Call = { operation: string; request?: string; response?: string; tokenUsage?: Tokens; webSearchUsage?: Search };
export class LlmUsageAccumulator {
  // Main Conversation can keep its strict model protocol; Job metering accepts one-sided and unordered evidence.
  private readonly ordered: boolean;
  constructor(ordered = true) { this.ordered = ordered; }
  private calls = new Map<string, Call>();
  fork(): LlmUsageAccumulator { const next = new LlmUsageAccumulator(this.ordered); next.calls = new Map(this.calls); return next; }
  /** Reduce evidence already checked by its caller. */
  observe(stage: "request" | "response", fact: UsageFact): void {
    const call: Call = { ...(this.calls.get(fact.callId) ?? { operation: fact.operation }) };
    if (this.ordered) valid(call.operation === fact.operation);
    if (stage === "response") call.operation = fact.operation;
    const tokens = fact.metadata?.tokenUsage, search = fact.metadata?.webSearchUsage;
    if (this.ordered) {
      const fingerprint = JSON.stringify([fact.operation, ...tokenMetrics.map(key => tokens?.[key] ?? null), search?.searchCalls ?? null, search?.complete ?? null]);
      valid(call[stage] === undefined || call[stage] === fingerprint);
      if (stage === "request" && call.request === undefined) valid(call.response === undefined);
      call[stage] = fingerprint;
    }
    if (stage === "response") { call.tokenUsage = tokens && { ...tokens }; call.webSearchUsage = search && { ...search }; }
    this.calls.set(fact.callId, call);
  }
  total(): LlmUsageTotals {
    const { tokenUsage, webSearchUsage } = zeroUsageTotals(); tokenUsage.requests = this.calls.size;
    for (const call of this.calls.values()) {
      if (tokenMetrics.some(key => call.tokenUsage?.[key] === undefined)) tokenUsage.incompleteRequests++;
      for (const key of tokenMetrics) { const value = call.tokenUsage?.[key]; if (value !== undefined) tokenUsage[key] = sum(tokenUsage[key], value); }
      if (call.operation === "search") {
        if (call.webSearchUsage) webSearchUsage.searchCalls = sum(webSearchUsage.searchCalls, call.webSearchUsage.searchCalls);
        if (!call.webSearchUsage?.complete) webSearchUsage.incompleteRequests++;
      }
    }
    sum(tokenUsage.inputTokens, tokenUsage.outputTokens); return { tokenUsage, webSearchUsage };
  }
}
