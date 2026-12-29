/** Source-bound recording and first-fault acknowledgement; a scope does not own clients. */
import { drain, observe, track } from "./async-work.js";
import type { AuditCallback, AuditEntry } from "./service.js";

export interface AuditScopeOptions {
  readonly record: (this: void, source: string, entry: AuditEntry) => Promise<void>;
  /** Close resources owned by this scope, after every submitted acknowledgement settles. */
  readonly [Symbol.asyncDispose]?: AsyncDisposable[typeof Symbol.asyncDispose];
}

export interface AuditScope extends AsyncDisposable {
  /** Accepts new work until shutdown starts or the first acknowledgement fails. */
  readonly active: boolean;
  /** Host diagnostics; author callbacks do not expose this. */
  readonly auditFailure: Readonly<{ source: string; cause: unknown }> | undefined;
  createAudit(source: string): AuditCallback;
  [Symbol.asyncDispose](): Promise<void>;
}

export function auditScopeClosed() { return new Error("Audit scope is closed."); }
export function auditScopeFailed() { return new Error("Audit scope acknowledgement failed."); }

export function checkSource(source: string): void {
  if (typeof source !== "string" || !source.length) throw new TypeError("A nonempty service source is required.");
}

export function withAuditSignal<E extends AuditEntry>(
  audit: (this: void, entry: E) => Promise<void>, signal: AbortSignal,
): AuditCallback<E> {
  return Object.freeze(Object.defineProperty(audit, "signal", { value: signal })) as AuditCallback<E>;
}

export function createAuditScope(options: AuditScopeOptions): AuditScope {
  const record = options?.record;
  if (typeof record !== "function") throw new TypeError("createAuditScope requires a record(source, entry) callback.");
  const disposer = Object.getOwnPropertyDescriptor(options, Symbol.asyncDispose);
  if (disposer ? !("value" in disposer) || typeof disposer.value !== "function" : Symbol.asyncDispose in options) {
    throw new TypeError("Invalid audit scope options disposer.");
  }
  const dispose: AuditScopeOptions[typeof Symbol.asyncDispose] = disposer?.value;
  const controller = new AbortController();
  const pending = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  let failure: AuditScope["auditFailure"];

  return Object.freeze({
    get active() { return !closing && !failure; },
    get auditFailure() { return failure; },
    createAudit(source: string) {
      checkSource(source);
      if (closing) throw auditScopeClosed();
      if (failure) throw auditScopeFailed();
      return withAuditSignal(function audit(...args: [AuditEntry]) {
        if (closing) return Promise.reject(auditScopeClosed());
        if (args.length !== 1) return Promise.reject(new TypeError("Audit requires exactly one entry."));
        // Existing callbacks can still deliver final evidence after a fault, until scope closing starts.
        return track<void>(pending, (resolve, reject) => {
          function onReject(cause: unknown) {
            if (failure) { reject(auditScopeFailed()); return; }
            failure = Object.freeze({ source, cause });
            controller.abort(auditScopeFailed());
            reject(cause);
          }
          try { observe(record(source, args[0]), () => resolve(), onReject); }
          catch (cause) { onReject(cause); }
        });
      }, controller.signal);
    },
    [Symbol.asyncDispose]() {
      if (!closing) {
        closing = Promise.resolve().then(async () => {
          await drain(pending);
          try {
            if (dispose) await Reflect.apply(dispose, options, []);
          } catch (cause) {
            if (failure) throw new AggregateError([auditScopeFailed(), cause], "Audit scope finalization failed.");
            throw cause;
          }
          if (failure) throw auditScopeFailed();
        });
        void closing.catch(() => {});
      }
      return closing;
    },
  });
}
