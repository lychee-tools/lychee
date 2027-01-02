/** Registered unified native adapters with test-only factory observation and exact-argument fault injection. */
import { createAuditScope } from "@lychee-tools/contract";
import { capturedFixtureTools, fixtureStorage, type ConversationRunnerOptions, type ToolContext } from "./fixtures.ts";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { createStore } from "../fixtures/storage.ts";

import type { JsonValue } from "@lychee-tools/contract";
import { WriteInvocation, writeBindingFor } from "../../conversation/write-binding.ts";
import { storageClient } from "../fixtures/services.ts";
import { code } from "../fixtures.ts";
type Input = Record<string, JsonValue>;
type Native = (...args: unknown[]) => Promise<unknown>;
type Hooks = { bind?(context: ToolContext): void; invoke?(input: Input, context: ToolContext, native: Native): unknown };
/** Fixture construction only; actual registered method and managed call are always applyChanges. */
function changeArguments(operation: string, input: Input): Input {
  if (operation === "applyChanges") return input;
  assert.equal(operation, "createProcurement");
  return { changes: [{ type: "create_procurement", ...input }] };
}
export function observeManaged(t: TestContext, source: string, observe: (context: ToolContext) => void) {
  const invoke = WriteInvocation.prototype.invoke;
  t.mock.method(WriteInvocation.prototype, "invoke", function(this: WriteInvocation, ...args: Parameters<typeof invoke>) {
    if (args[0].owner.name === source) observe(args[1] as unknown as ToolContext);
    return Reflect.apply(invoke, this, args);
  });
}
export function storageConversation(t: TestContext, _operation: string, hooks: Hooks = {}, source = "storage"): Pick<ConversationRunnerOptions, "configureServices"> {
  let context: ToolContext;
  if (hooks.bind || hooks.invoke) observeManaged(t, source, ctx => { context = ctx; hooks.bind?.(ctx); });
  if (hooks.invoke) t.mock.method(storageClient, "create", (...args: Parameters<typeof createStore>) => {
    const store = createStore(...args), implementation = store.applyChanges;
    return { ...store, applyChanges(input: Input) {
      return hooks.invoke!(input, context, (...values) => Reflect.apply(implementation, store, values));
    } };
  });
  return { configureServices(services) {
    assert(services.storage);
    if (source === "storage") return services;
    const { storage, ...rest } = services;
    return { ...rest, [source]: storage };
  } };
}
export async function storageAttempt(t: TestContext, operation: string, originalInput: Input, replacementInput: Input,
  violation: "replacement" | "extra-argument" | "second-attempt", ledgerFile: string) {
  const original = changeArguments(operation, originalInput), replacement = changeArguments(operation, replacementInput);
  const tool = capturedFixtureTools({ storage: fixtureStorage(ledgerFile) }).tools.find(t => t.kind === "write")!;
  const binding = writeBindingFor(tool)!;
  void t;
  let transactions = 0;
  await using auditScope = createAuditScope({ async record(_, { event }) { if (event === "storage.beforeTransaction") transactions++; } });
  const store = createStore(ledgerFile, { audit: auditScope.createAudit("storage") });
  const scope = new WriteInvocation(binding, original, () => {}, async () => {}, async () => {});
  scope.addTargets("storage", new Map([["applyChanges", { owner: binding.owner, authority: binding.method.authority,
    receiver: store, method: store.applyChanges, invoke: (...args) => Reflect.apply(store.applyChanges, store, args) }]]));
  const context = {} as ToolContext;
  scope.attach(context);
  if (violation === "replacement") await assert.rejects(async () => tool.execute(replacement, context), code("INVALID_ARGUMENT"));
  else if (violation === "extra-argument") {
    await assert.rejects(Reflect.apply(tool.execute, undefined, [original, context, "extra"]), code("INVALID_ARGUMENT"));
    scope.close(); return transactions;
  } else assert.equal((await tool.execute(original, context)).status, "completed");
  await assert.rejects(async () => tool.execute(original, context), code("INVALID_ARGUMENT"));
  scope.close(); return transactions;
}
