/** Standalone sandbox fixtures, built from captured operations without an execution/approval owner. */
import { Type } from "typebox";
import type { JSONSchema7 } from "json-schema";
import type { Operation } from "@lychee-tools/contract";
import type { ServiceDefinitions, AgentOptions, ConversationTool, ConversationToolContext } from "../../index.ts";
import { captureOperationRegistry } from "../../conversation/operations.ts";
import { createReadTools } from "../../conversation/codemode/tool.ts";
import { createScopedClientMethod } from "../../conversation/client-method.ts";
import { methodValue } from "../../conversation/agent-binding.ts";
import { assembleAgentTools } from "../../conversation/agent-tools.ts";
import { captureTools } from "../../conversation/tools.ts";

export function fixtureAgent(expose: readonly string[], options: Partial<AgentOptions> = {}): AgentOptions {
  return { name: "query", description: "Synthetic query", expose, ...options };
}
/** Construction/metadata assertions share Runner's own capture, never a second write path. */
export function capturedFixtureTools(services: ServiceDefinitions, options = fixtureAgent(Object.keys(services))) {
  return captureTools(assembleAgentTools(captureOperationRegistry(services, options).agent!));
}

/** Unsafe is intentional for hand-authored schema and validator-negative test cases. */
export const operation = (kind: Operation["kind"], description: string, input: JSONSchema7, output: JSONSchema7) => ({
  kind, description, inputSchema: Type.Unsafe<Record<string, unknown>>(input), outputSchema: Type.Unsafe<unknown>(output),
});
export function sandboxTool(services: ServiceDefinitions = {}, options: Partial<AgentOptions> = {}): ConversationTool {
  const { agent } = captureOperationRegistry(services, fixtureAgent(Object.keys(services), options));
  const modules = agent!.exposed.map(source => ({ ...source, methods: source.methods.filter(op => op.kind === "read") }));
  return createReadTools(agent!, modules)[0];
}
/** Fixtures exercising sandbox behavior directly supply only explicit managed read callbacks. */
export function scopedFixtureClients(clients: Record<string, object>): ConversationToolContext["clients"] {
  return Object.fromEntries(Object.entries(clients).map(([name, client]) => [name, Object.fromEntries(Object.keys(client).map(key => {
    const fn = methodValue(client, key);
    return [key, createScopedClientMethod((...args) => Reflect.apply(fn, client, args), (invoke, admit) => { admit?.(); return invoke(); })];
  }))])) as ConversationToolContext["clients"];
}

/** Preserve literal schema types in hand-authored tools. Runner performs admission. */
export const parametersFixture = <T extends JSONSchema7>(schema: T): T => schema;
