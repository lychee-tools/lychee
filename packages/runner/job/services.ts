/** Job-specific record routing, business logging and service diagnostics. */
import { isProxy } from "node:util/types";
import { createAuditScope } from "@lychee-tools/contract";
import type { JobClients } from "./types.ts";
import type { CapturedServices } from "../service-definitions.ts";
import type { Logger, LogPayload } from "../types.ts";
import { acquireService, settleServices } from "../services.ts";
import { error, RunnerError } from "../errors.ts";
import { diagnostic } from "../diagnostic.ts";
import type { Writer } from "./writer.ts";

export async function bindServices<TClients extends JobClients>(options: { services: CapturedServices }, writer: Writer) {
  let logging = true;
  const owned: AsyncDisposable[] = [], roots = new WeakSet<object>();
  const scope = createAuditScope({ record: (source, entry) => writer.audit(source, entry, options.services[source].validateAudit) });
  // The writer needs the boundary fault even if every caller catches the rejected ACK.
  scope.createAudit("job").signal.addEventListener("abort", () => {
    writer.recordingFailure ??= writer.fault(error("INVALID_ARGUMENT", "audit", scope.auditFailure!.cause));
  }, { once: true });
  function rejected<T>(cause: unknown): Promise<T> {
    const operation = Promise.reject<T>(cause); void operation.catch(() => {}); return operation;
  }
  const bindLog = (method: keyof Logger): Logger["info"] => (...args) => {
    if (logging && !writer.recordingFailure) return writer[method](...args);
    return rejected(logging ? writer.recordingFailure : writer.fault(error("CONTEXT_CLOSED", "log")));
  };
  const log: Logger = Object.freeze({ info: bindLog("info"), warning: bindLog("warning"), error: bindLog("error") });
  async function report(captured: LogPayload): Promise<void> {
    try { await writer.runnerLog("service.call_failed", captured); }
    catch { if (writer.isOpen()) writer.unrecordedFailure ??= { diagnostic: captured }; }
  }
  async function close() {
    logging = false;
    const failures = await settleServices(owned);
    try { await scope[Symbol.asyncDispose](); }
    catch (cause) { if (!scope.auditFailure) failures.push(cause); }
    return failures;
  }
  try {
    const services: Record<string, unknown> = Object.create(null);
    for (const [name, definition] of Object.entries(options.services)) {
      let factoryFailed = false;
      let managed: Awaited<ReturnType<typeof acquireService>>;
      try { managed = await acquireService(definition, scope, name, owned, roots, { onFactoryFailure: () => { factoryFailed = true; } }); }
      catch (cause) {
        const fault = writer.recordingFailure;
        if (fault) {
          if (!isProxy(cause) && cause instanceof AggregateError) {
            throw writer.fault(error(fault.code, fault.phase, new AggregateError([fault, cause], "Audit and client acquisition failed.")));
          }
          throw fault;
        }
        if (!factoryFailed && !RunnerError.is(cause) && cause instanceof TypeError) throw error("INVALID_ARGUMENT", "services", cause);
        throw cause;
      }
      const bindings: Record<string, unknown> = Object.create(null);
      for (const [method, implementation] of Object.entries(managed.client) as [string, (...args: unknown[]) => Promise<unknown>][]) {
        bindings[method] = (...args: unknown[]) => {
          // A business-log failure is not an ACK failure; the writer still closes Job work.
          if (writer.recordingFailure && !scope.auditFailure) return rejected(writer.recordingFailure);
          const closed = !logging;
          const admitted = scope.active && !closed;
          let failure: { cause: unknown; captured: LogPayload } | undefined;
          const operation = admitted ? managed.observeCall(() => implementation(...args), cause => {
            failure = { cause, captured: diagnostic(cause) };
          }) : implementation(...args);
          if (!admitted) {
            const denied = closed ? operation.catch(cause => { throw writer.fault(error("CONTEXT_CLOSED", name, cause)); }) : operation;
            void denied.catch(() => {}); return denied;
          }
          const observed = operation.catch(async cause => {
            await report(failure && Object.is(failure.cause, cause) ? failure.captured : diagnostic(cause));
            throw cause;
          });
          void observed.catch(() => {}); return observed;
        };
      }
      services[name] = Object.freeze(bindings);
    }
    if (writer.recordingFailure) throw writer.recordingFailure;
    return { services: Object.freeze(services) as Readonly<TClients>, logger: log, close };
  } catch (cause) {
    const failures = await close();
    if (failures.length) throw new AggregateError([cause, ...failures], "Client creation and cleanup failed.");
    throw cause;
  }
}
