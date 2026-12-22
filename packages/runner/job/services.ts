/** Run-local admission/diagnostics and ownership; operation lifetimes belong to each client. */
import { isPromise, isProxy } from "node:util/types";
import type { JobClients } from "./types.ts";
import type { AuditValidator } from "../audit-definitions.ts";
import type { CapturedServices } from "../service-definitions.ts";
import type { Logger } from "../types.ts";
import type { AuditCallback } from "@lychee-tools/contract";
import { captureAsyncDisposable, clientMethods, disposeServices, settleServices } from "../services.ts";
import { error } from "../errors.ts";
import { argument, object } from "../value.ts";
import { diagnostic } from "../diagnostic.ts";
import type { Writer } from "./writer.ts";


export async function bindServices<TClients extends JobClients>(options: { services: CapturedServices }, writer: Writer) {
  let accepting = true, auditing = true;
  // Keys are original instance identities. Values retain captured dispose and its original receiver.
  const owned = new Map<object, AsyncDisposable>();
  function closed(phase: string) { return writer.fault(error("CONTEXT_CLOSED", phase)); }
  function ensureOpen(phase: string): void {
    if (!accepting || !writer.isOpen()) throw closed(phase);
    if (writer.recordingFailure) throw writer.recordingFailure;
  }
  const bindLog = (method: keyof Logger): Logger["info"] => (...args) => {
    if (accepting && !writer.recordingFailure) return writer[method](...args);
    const rejected = Promise.reject<void>(accepting && writer.recordingFailure ? writer.recordingFailure : closed("log"));
    void rejected.catch(() => {}); return rejected;
  };
  const log: Logger = Object.freeze({ info: bindLog("info"), warning: bindLog("warning"), error: bindLog("error") });
  const bindAudit = (service: string, validate: AuditValidator): AuditCallback => (...args) => {
    const operation = (async () => {
      if (!auditing || !writer.isOpen()) throw closed("audit");
      try {
        argument(args.length === 1);
        await writer.audit(service, args[0], validate);
      }
      catch (cause) {
        writer.recordingFailure ??= writer.fault(error("INVALID_ARGUMENT", "audit", cause));
        throw cause;
      }
    })();
    void operation.catch(() => {}); return operation;
  };
  async function report(cause: unknown): Promise<void> {
    const captured = diagnostic(cause);
    try { await writer.runnerLog("service.call_failed", captured); }
    catch { if (writer.isOpen()) writer.unrecordedFailure ??= { diagnostic: captured }; }
  }
  function call(phase: string, method: (...args: never[]) => unknown, receiver: object, args: unknown[]): unknown {
    try { ensureOpen(phase); }
    catch (cause) { const rejected = Promise.reject(cause); void rejected.catch(() => {}); return rejected; }
    let result: unknown;
    try { result = Reflect.apply(method, receiver, args); }
    catch (cause) { void report(cause); throw cause; }
    // The client contract constrains disposal only: synchronous business results keep their native shape too.
    if (!isPromise(result)) return result;
    const operation = result.catch(async cause => { await report(cause); throw cause; });
    void operation.catch(() => {}); return operation;
  }
  try {
    const views = new Map<object, object>();
    const services: Record<string, unknown> = Object.create(null);
    for (const [name, definition] of Object.entries(options.services)) {
      ensureOpen("services");
      // Sequential creation, undefined receiver and exactly one audit argument, even for definition aliases.
      const created: unknown = Reflect.apply(definition.createClient, undefined, [bindAudit(name, definition.validateAudit)]);
      // Do not assimilate synchronous objects, thenables or Proxy Promises.
      argument(!isProxy(created) && isPromise(created));
      const client: unknown = await created;
      argument(object(client) && [Object.prototype, null].includes(Object.getPrototypeOf(client)));
      const disposable = captureAsyncDisposable(client);
      // Own the safely disposable root before any remaining capability validation or binding can fail.
      if (disposable && !owned.has(client)) owned.set(client, disposable);
      const methods = clientMethods(client);
      let view = views.get(client);
      if (!view) {
        const bindings: Record<string, unknown> = Object.create(null);
        for (const [method, implementation] of Object.entries(methods)) {
          argument(typeof implementation === "function" && !isProxy(implementation));
          bindings[method] = (...args: unknown[]) => call(name, implementation as (...args: never[]) => unknown, client, args);
        }
        view = Object.freeze(bindings); views.set(client, view);
      }
      services[name] = view;
    }
    const stop = () => { accepting = false; };
    return {
      services: Object.freeze(services) as Readonly<TClients>,
      logger: log,
      stop,
      async close() {
        stop();
        try { return await settleServices(owned.values()); }
        finally { auditing = false; }
      },
    };
  } catch (cause) {
    accepting = false;
    try { await disposeServices(owned.values()); }
    catch (cleanup) { throw new AggregateError([cause, cleanup], "Client creation and cleanup failed."); }
    finally { auditing = false; }
    throw cause;
  }
}
