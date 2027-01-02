import { emptyCredentials } from "./fixtures/credentials.ts";
/** Declaration-only LLM Agent metadata and its public schemas. */
import assert from "node:assert/strict";
import test from "node:test";
import { createLlmService } from "../index.ts";
import { generateRequestSchema, generateResponseSchema, searchRequestSchema, searchResponseSchema } from "../contracts.ts";

test("LLM Agent factory has only declared auxiliary operations, reusing frozen business schemas by identity", () => {
  const module = createLlmService({ credentials: emptyCredentials(), model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 });
  assert.ok(Object.isFrozen(module) && Object.isFrozen(module.operations));
  assert.deepEqual(Object.entries(module.operations).map(([name, m]) => [name, m.kind]), [["generate", "read"], ["search", "read"]]);
  for (const [index, [parameters, resultSchema]] of [[generateRequestSchema, generateResponseSchema], [searchRequestSchema, searchResponseSchema]].entries()) {
    assert.equal(Object.values(module.operations)[index].inputSchema, parameters); assert.equal(Object.values(module.operations)[index].outputSchema, resultSchema);
    assert.ok(Object.isFrozen(Object.values(module.operations)[index]));
  }
  assert.deepEqual(Object.keys(module).sort(), ["audits", "clientFactory", "description", "operations", "summarizeAudit"]);
  assert.deepEqual(Object.keys(module.audits).sort(), ["llm.request", "llm.response"]);
  assert.ok(module.description.trim() && module.description.isWellFormed());
  assert.match(module.description, /Inputs are sent externally/);
  assert.match(module.operations.generate.description, /sent to the model provider and included in the private LLM audit record/);
  assert.match(module.operations.search.description, /keep private data and personal information out of public searches/);
  for (const { description } of [module, ...Object.values(module.operations)]) {
    assert.doesNotMatch(description, /main chat|script results|private orders/i);
  }
});
