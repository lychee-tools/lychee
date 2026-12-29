/** Managed acquisition and one client's ownership. The audit scope only records evidence. */
import { auditScopeClosed, auditScopeFailed, checkSource, withAuditSignal, type AuditScope } from "./audit-scope.js";
import { drain, observe, track } from "./async-work.js";
import { requireClientFactory, type AuditCallback, type AuditEntry, type AuditEvents, type ClientFactory, type ManagedClient } from "./service.js";

function admitScope(scope: AuditScope): void {
  if (scope.auditFailure) throw auditScopeFailed();
  if (!scope.active) throw auditScopeClosed();
}

/** Acquire and own one independent client. Dispose it before disposing the audit scope. */
export function createClient<C extends object, E extends AuditEntry>(options: {
  service: { readonly description: string; readonly audits: AuditEvents; readonly clientFactory: ClientFactory<C, E> };
  scope: AuditScope;
  source: string;
}): Promise<ManagedClient<C>> {
  try {
    const { service, scope, source } = options;
    checkSource(source);
    const factory = requireClientFactory(Object.getOwnPropertyDescriptor(service, "clientFactory")).value as ClientFactory<C, E>;
    admitScope(scope);
    const scopedAudit: AuditCallback<E> = scope.createAudit(source);
    const calls = new Set<Promise<unknown>>(), audits = new Set<Promise<unknown>>();
    let auditOpen = true, closing: Promise<void> | undefined;
    let dispose: (() => PromiseLike<void>) | undefined;

    const audit = withAuditSignal(function audit(...args: [E]) {
      if (!auditOpen) return Promise.reject(new Error("Client audit is closed."));
      if (args.length !== 1) return Promise.reject(new TypeError("Audit requires exactly one entry."));
      return track<void>(audits, (resolve, reject) => observe(scopedAudit(args[0]), () => resolve(), reject));
    }, scopedAudit.signal);

    function close(): Promise<void> {
      if (!closing) {
        // Set the local admission gate before invoking native cleanup. Cleanup may unblock calls.
        closing = Promise.resolve().then(async () => {
          try { await dispose?.(); }
          finally {
            await drain(calls);
            auditOpen = false;
            await drain(audits);
          }
        });
        void closing.catch(() => {});
      }
      return closing;
    }

    function wrap(raw: C): ManagedClient<C> {
      if (raw === null || typeof raw !== "object") throw new TypeError("Invalid service client.");
      const prototype = Object.getPrototypeOf(raw);
      if (prototype !== Object.prototype && prototype !== null) throw new TypeError("Invalid service client prototype.");
      const disposer = Object.getOwnPropertyDescriptor(raw, Symbol.asyncDispose);
      if (disposer ? !("value" in disposer) || typeof disposer.value !== "function" : Symbol.asyncDispose in raw) {
        throw new TypeError("Invalid service client disposer.");
      }
      if (disposer) {
        const nativeDispose = disposer.value;
        dispose = () => Reflect.apply(nativeDispose, raw, []);
      }
      // A late handoff still transfers a valid disposer, but no client can be published.
      admitScope(scope);
      const view: Record<PropertyKey, unknown> = Object.create(null);
      for (const key of Reflect.ownKeys(raw)) {
        if (key === Symbol.asyncDispose) continue;
        if (typeof key !== "string" || key === "then") throw new TypeError("Invalid service client member.");
        const field = Object.getOwnPropertyDescriptor(raw, key);
        if (!field?.enumerable || !("value" in field) || typeof field.value !== "function") {
          throw new TypeError("Invalid service client method.");
        }
        const method = field.value;
        view[key] = (...args: unknown[]) => {
          if (closing) return Promise.reject(new Error("Service client is closed."));
          return track<unknown>(calls, (resolve, reject) => {
            admitScope(scope);
            // Preserve the native receiver and start synchronously at admission.
            observe(Reflect.apply(method, raw, args), value => {
              try {
                if (scope.auditFailure) throw auditScopeFailed();
                resolve(value);
              } catch (cause) { reject(cause); }
            }, reject);
          });
        };
      }
      Object.defineProperty(view, Symbol.asyncDispose, { value: close });
      admitScope(scope);
      return Object.freeze(view) as ManagedClient<C>;
    }

    admitScope(scope);
    return new Promise<ManagedClient<C>>((resolve, reject) => {
      function rejectAfterClose(cause: unknown): void {
        void close().then(() => reject(cause), cleanup => {
          reject(new AggregateError([cause, cleanup], "Client creation and cleanup failed."));
        });
      }
      try {
        observe<C>(factory(audit), raw => {
          try { resolve(wrap(raw)); } catch (cause) { rejectAfterClose(cause); }
        }, rejectAfterClose);
      } catch (cause) { rejectAfterClose(cause); }
    });
  } catch (cause) { return Promise.reject(cause); }
}
