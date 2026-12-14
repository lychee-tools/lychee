/** Assertions on accumulated business evidence fold current published results, never raw history. */
import { addLlmUsage, emptyLlmUsage } from "../fixtures/usage.ts";
import type { SummaryOf, ConversationRunResult, ConversationSummary } from "../../index.ts";
import type { stage2Services } from "./fixtures.ts";

export function fixtureMetrics(summary: ConversationRunResult["summary"]) {
  return summary as SummaryOf<typeof stage2Services>;
}

export function publishedTotals(summary: ConversationSummary) {
  const usage = emptyLlmUsage();
  let commits = 0;
  for (const result of summary.results) {
    const { chat, llm, storage } = fixtureMetrics(result.summary);
    if (chat !== undefined) addLlmUsage(usage, chat);
    if (llm !== undefined) addLlmUsage(usage, llm);
    commits += storage?.writeStats.commits ?? 0;
  }
  return { ...usage, writeStats: { commits } };
}
