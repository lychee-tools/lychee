import assert from "node:assert/strict";
import test from "node:test";
import { Compile } from "typebox/compile";
import { checkLlmUsageTotals, llmUsageTotalsSchema } from "../index.ts";

test("the public usage schema validates the archived shape and the validator also checks counter relationships", () => {
  const shape = Compile(llmUsageTotalsSchema);
  const historical = JSON.parse(`{
    "tokenUsage":{"requests":4,"incompleteRequests":3,"inputTokens":20,"outputTokens":6,"cacheReadTokens":2,"cacheWriteTokens":0,"reasoningTokens":1},
    "webSearchUsage":{"searchCalls":2,"incompleteRequests":2}
  }`) as unknown;
  assert(shape.Check(historical));
  assert(checkLlmUsageTotals(historical));
  for (const [section, key] of Object.entries(historical).flatMap(([section, counters]) =>
    Object.keys(counters).map(key => [section, key] as const))) {
    const missing = structuredClone(historical) as unknown as Record<string, Record<string, number>>;
    delete missing[section][key];
    assert.equal(shape.Check(missing), false, `${section}.${key} is required`);
    assert.equal(checkLlmUsageTotals(missing), false);
  }
  for (const malformed of [
    { ...historical, source: "chat" },
    { ...historical, tokenUsage: { ...historical.tokenUsage, totalTokens: 26 } },
    { ...historical, webSearchUsage: { ...historical.webSearchUsage, searchCalls: Number.MAX_SAFE_INTEGER + 1 } },
  ]) {
    assert.equal(shape.Check(malformed), false);
    assert.equal(checkLlmUsageTotals(malformed), false);
  }
  for (const invalid of [
    { ...historical, tokenUsage: { ...historical.tokenUsage, cacheReadTokens: 21 } },
    { ...historical, tokenUsage: { ...historical.tokenUsage, requests: 0 } },
    { ...historical, webSearchUsage: { ...historical.webSearchUsage, incompleteRequests: 5 } },
  ]) {
    assert(shape.Check(invalid), "shape alone cannot check relationships between counters");
    assert.equal(checkLlmUsageTotals(invalid), false);
  }
});
