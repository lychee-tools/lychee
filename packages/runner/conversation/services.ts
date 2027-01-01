/** Per-call audited services and invocation-local views of explicitly supplied read capabilities. */
import type { JsonValue } from "@lychee-tools/contract";
import { argument } from "../value.ts";
import { RunnerError } from "../errors.ts";
import type { ToolContext } from "./tool-types.ts";
import type { LogPayload } from "../types.ts";
import { WriteInvocation, writeBindingFor, methodValue, type WriteTarget } from "./write-binding.ts";
import { acquireService, disposeServices } from "../services.ts";
import type { ConversationExecution, ToolExecutionScope } from "./execute.ts";
import { isApiLoader } from "./codemode/load-api.ts";
import { captureOperationResult } from "./operation-result.ts";
import { createScopedClientMethod } from "./client-method.ts";
import { captureServiceFailure } from "./failure.ts";

const unsafeMembers = new Set(["__proto__", "constructor", "prototype", "then", "toJSON"]);
export async function bindConversationServices(execution: ConversationExecution, scope: ToolExecutionScope) {
  let accepting = true, factoryFailed = false;
  const owned: AsyncDisposable[] = [], roots = new WeakSet<object>();
  const invocation = new WriteInvocation(writeBindingFor(scope.tool), scope.arguments,
    () => execution.admitCall(scope), () => execution.checkOwnership(), cause => execution.serviceFailure(cause));
  const pending = new Set<Promise<unknown>>();
  function track<T>(operation: Promise<T>): Promise<T> {
    pending.add(operation);
    void operation.then(() => pending.delete(operation), () => pending.delete(operation));
    return operation;
  }
  function closed(phase: string) {
    return new RunnerError("CONTEXT_CLOSED", phase, { conversationId: execution.file.state.conversationId, turnSequence: execution.turnSequence });
  }
  function admit() {
    if (!accepting) throw closed("conversation.tool");
    execution.admitCall(scope);
  }
  function tracked<T>(invoke: () => Promise<T>, action = true): Promise<T> {
    try {
      if (!accepting) throw closed("conversation.tool");
      if (action) admit();
      return track(invoke());
    } catch (cause) { const rejected = Promise.reject<T>(cause); void rejected.catch(() => {}); return rejected; }
  }
  async function cleanup() {
    accepting = false; invocation.close();
    try { await disposeServices(owned); }
    finally { await Promise.allSettled([...pending]); }
  }
  try {
    const clients: Record<string, object> = Object.create(null);
    const managedFunctions = new Set<unknown>(), readFunctions = new Set<unknown>();
    for (const [source, definition] of isApiLoader(scope.tool.execute) ? [] : Object.entries(execution.config.auxiliaryServices)) {
      admit();
      const owner = execution.config.operationSources[source];
      const operations = new Set(owner?.methods.map(method => method.name));
      const { client, raw, methods, observeCall } = await acquireService(definition, execution.auditScope, source, owned, roots, {
        onFactoryFailure: () => { factoryFailed = true; },
        capture: (name, result, reject) => operations.has(name) ? captureOperationResult(result, reject) : undefined,
      });
      await execution.checkOwnership(); admit();
      const view: Record<string, unknown> = Object.create(null);
      argument(!Object.hasOwn(client, "managedWrites"));
      if (owner) {
        const targets = new Map<string, WriteTarget>();
        for (const operation of owner.methods) {
          const method = methods.get(operation.name);
          argument(typeof method === "function");
          if (operation.kind !== "write") continue;
          argument(!readFunctions.has(method));
          managedFunctions.add(method);
          const invoke = methodValue(client, operation.name);
          targets.set(operation.name, Object.freeze({ owner, authority: operation.authority, receiver: raw, method,
            invoke: (...args: unknown[]) => captureServiceFailure(observeCall, () => invoke(...args)) }));
        }
        invocation.addTargets(source, targets);
      }
      const reads = owner?.methods.filter(operation => operation.kind === "read").map(operation => operation.name) ?? [];
      for (const name of reads) {
        argument(!unsafeMembers.has(name));
        const method = methods.get(name);
        argument(typeof method === "function");
        argument(!managedFunctions.has(method)); readFunctions.add(method);
        // Declared reads are detached as JsonValue by the acquisition capture hook.
        const invoke = methodValue(client, name) as (...args: unknown[]) => Promise<JsonValue>;
        view[name] = createScopedClientMethod((...args) => captureServiceFailure(observeCall, () => invoke(...args)),
          (invoke, admitChild) => tracked(() => execution.checkOwnership(() => {
            admit();
            admitChild?.();
            return invoke();
          })));
      }
      clients[source] = Object.freeze(view);
    }
    const context: ToolContext = Object.freeze({
      clients: Object.freeze(clients), abortSignal: execution.controller.signal,
      // Admitted completion logs remain writable during stop/draining, until the view closes.
      logger: Object.freeze({
        info: (event: string, payload?: LogPayload) => tracked(() => execution.log("info", event, payload), false),
        warning: (event: string, payload?: LogPayload) => tracked(() => execution.log("warning", event, payload), false),
        error: (event: string, payload?: LogPayload) => tracked(() => execution.log("error", event, payload), false),
      }),
    });
    invocation.attach(context);
    return { context, finish: cleanup };
  } catch (cause) {
    try { await cleanup(); }
    catch (cleanup) { return { bindingFailure: { kind: "cleanup", cause, cleanup } } as const; }
    if (factoryFailed) return { bindingFailure: { kind: "factory", cause } } as const;
    throw cause;
  }
}
