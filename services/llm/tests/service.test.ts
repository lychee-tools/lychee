import { emptyCredentials } from "./fixtures/credentials.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createLlmService } from "../index.ts";
test("LLM Service creates no transport client at definition time and each invocation creates a fresh lazy client", async () => {
  let audits = 0; const definition = createLlmService({ credentials: emptyCredentials(), model: { id: "gpt-6-luna", thinking: "medium" }, timeoutMs: 300_000 }); assert.ok(Object.isFrozen(definition)); assert.deepEqual(Object.keys(definition), ["description", "audits", "summarizeAudit", "createClient", "operations"]);
  assert.throws(() => Reflect.apply(createLlmService, undefined, [{}]), TypeError);
  const audit = async () => { audits++; }, one = await definition.createClient(audit), two = await definition.createClient(audit);
  assert.notEqual(one, two); assert.equal(audits, 0); await one[Symbol.asyncDispose]();
  await assert.rejects(one.generate({ instructions: "synthetic", input: "", outputSchema: {} }), e => (e as { code: string }).code === "CONTEXT_CLOSED");
  await two[Symbol.asyncDispose](); assert.equal(audits, 0);
});
