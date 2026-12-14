/** Per-call audited services and invocation-local views of explicitly supplied read capabilities. */
import { isPromise } from "node:util/types";
import { argument, object } from "../value.ts";
import { queries } from "../job/queries.ts";
import { childRecordScope } from "./child-records.ts";
import { RunnerError } from "../errors.ts";
import type { ConversationToolContext } from "./types.ts";
import type { LogPayload } from "../types.ts";
import { AgentInvocation, agentBindingFor, methodValue, type WriteTarget } from "./agent-binding.ts";
import { captureAsyncDisposable, clientMethods, disposeServices } from "../services.ts";
import type { AuditCallback } from "@lychee-tools/contract";
import type { ConversationExecution, ToolExecutionScope } from "./execute.ts";
import { isApiLoader } from "./codemode/load-api.ts";
import { createScopedClientMethod } from "./client-method.ts";

const unsafeMembers = new Set(["__proto__", "constructor", "prototype", "then", "toJSON"]);
function plain(value: unknown): asserts value is object {
  argument(object(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)));
}

export async function bindConversationServices(execution: ConversationExecution, scope: ToolExecutionScope) {
  let accepting = true, auditing = true, factoryFailed = false;
  const owned = new Map<object, AsyncDisposable>();
  const invocation = new AgentInvocation(agentBindingFor(scope.tool), scope.arguments,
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
  const bindAudit = (source: string): AuditCallback => (...args) => {
    const operation = (async () => {
      if (!auditing) throw closed("conversation.audit");
      const event = await execution.audit(source, ...args);
      if (execution.config.recheckAfterAck[source]?.includes(event)) { await execution.checkOwnership(); admit(); }
    })();
    return track(operation);
  };
  const history = queries(execution.config.recordDirectory);
  const children = childRecordScope(history.subscribeRecords, execution.controller.signal, admit);
  async function cleanup() {
    accepting = false; invocation.close();
    try {
      const [clients, observations] = await Promise.allSettled([disposeServices(owned.values()), children.finish()]);
      await Promise.allSettled([...pending]);
      const failures = [clients, observations].flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, "Conversation service cleanup failed.");
    } finally { auditing = false; }
  }
  try {
    const clients: Record<string, object> = Object.create(null);
    const managedFunctions = new Set<unknown>(), readFunctions = new Set<unknown>();
    for (const [source, definition] of isApiLoader(scope.tool.execute) ? [] : Object.entries(execution.config.services)) {
      admit();
      let created: unknown, client: unknown;
      // Only a factory throw/rejection is a tool-scoped initialization failure.
      try { created = Reflect.apply(definition.createClient, undefined, [bindAudit(source)]); }
      catch (cause) { factoryFailed = true; throw cause; }
      argument(isPromise(created));
      try { client = await created; }
      catch (cause) { factoryFailed = true; throw cause; }
      plain(client);
      const disposable = captureAsyncDisposable(client);
      if (disposable && !owned.has(client)) owned.set(client, disposable);
      await execution.checkOwnership(); admit();
      const methods = clientMethods(client);
      const view: Record<string, unknown> = Object.create(null);
      argument(!Object.hasOwn(methods, "managedWrites"));
      const owner = execution.config.operationSources[source];
      if (owner) {
        const targets = new Map<string, WriteTarget>();
        for (const operation of owner.methods) {
          const method = methodValue(client, operation.name);
          if (operation.kind !== "write") continue;
          argument(!readFunctions.has(method));
          managedFunctions.add(method);
          targets.set(operation.name, Object.freeze({ owner, receiver: client, method, authority: operation.authority }));
        }
        invocation.addTargets(source, targets);
      }
      const reads = owner ? owner.methods.filter(operation => operation.kind === "read").map(operation => operation.name) : Object.keys(methods);
      for (const name of reads) {
        argument(!unsafeMembers.has(name));
        const method = methodValue(client, name);
        argument(!managedFunctions.has(method)); readFunctions.add(method);
        view[name] = createScopedClientMethod((...args) => Reflect.apply(method, client, args),
          (invoke, admitChild) => tracked(() => execution.checkOwnership(() => {
            admit();
            admitChild?.();
            return invoke();
          })));
      }
      clients[source] = Object.freeze(view);
    }
    const context: ConversationToolContext = Object.freeze({
      clients: Object.freeze(clients), abortSignal: execution.controller.signal,
      // Admitted completion logs remain writable during stop/draining, until the view closes.
      logger: Object.freeze({
        info: (event: string, payload?: LogPayload) => tracked(() => execution.log("info", event, payload), false),
        warning: (event: string, payload?: LogPayload) => tracked(() => execution.log("warning", event, payload), false),
        error: (event: string, payload?: LogPayload) => tracked(() => execution.log("error", event, payload), false),
      }),
      jobs: Object.freeze({ listJobs: (...args) => tracked(() => history.listJobs(...args)),
        listRunResults: (...args) => tracked(() => history.listRunResults(...args)),
        getRunResult: (...args) => tracked(() => history.getRunResult(...args)),
        subscribeRecords: children.subscribe } satisfies ConversationToolContext["jobs"]),
    } satisfies ConversationToolContext);
    invocation.attach(context);
    return { context, invocation, finish: cleanup };
  } catch (cause) {
    try { await cleanup(); }
    catch (cleanup) { return { bindingFailure: { kind: "cleanup", cause, cleanup } } as const; }
    if (factoryFailed) return { bindingFailure: { kind: "factory", cause } } as const;
    throw cause;
  }
}
