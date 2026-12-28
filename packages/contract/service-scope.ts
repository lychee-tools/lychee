/** Source binding, shared admission, and client ownership. No host-specific IO or validation. */
import type { AuditCallback, AuditEntry } from "./service.js";

/** The capability given to a definition's factory, not to its consumer. */
export interface ServiceContext<E extends AuditEntry = AuditEntry> {
  readonly audit: AuditCallback<E>;
  readonly signal: AbortSignal;
}

declare const clientContext: unique symbol;
/** Opaque source binding obtained from a ServiceScope. */
export interface ServiceClientContext { readonly [clientContext]: true }

export interface ServiceScopeOptions {
  readonly audit: (this: void, source: string, entry: AuditEntry) => Promise<void>;
}
export interface ServiceScope extends AsyncDisposable {
  createContext(source: string): ServiceClientContext;
  [Symbol.asyncDispose](): Promise<void>;
  /** Owner-only evidence; clients and author contexts do not expose this. */
  readonly auditFailure: Readonly<{ source: string; cause: unknown }> | undefined;
}

type Factory = (this: void, context: ServiceContext) => Promise<object>;
type Create = (factory: Factory) => Promise<object>;

// A versioned, realm-local weak registry shares issued tokens across loaded copies. A binding
// has no public dispatch method and a lookalike cannot intercept the author factory.
const scopeRegistry = Symbol.for("@lychee-tools/contract/service-scope/1");
const realm = globalThis as typeof globalThis & { [scopeRegistry]?: WeakMap<ServiceClientContext, Create> };
const bindings = realm[scopeRegistry] ?? new WeakMap<ServiceClientContext, Create>();
if (!realm[scopeRegistry]) Object.defineProperty(realm, scopeRegistry, { value: bindings });

function closed() { return new Error("Service context is closed."); }
function failed() { return new Error("Service scope audit acknowledgement failed."); }
function invalid(message: string): never { throw new TypeError(message); }

// Intrinsic `then` checks the Promise brand, without reading `then` on arbitrary values.
// Both callbacks must return normally: the otherwise-unused reaction must not reject.
function observe<T>(value: unknown, resolve: (value: T) => void, reject: (reason: unknown) => void): void {
  Reflect.apply(Promise.prototype.then, value, [resolve, reject]);
}

function track<T>(pending: Set<Promise<unknown>>, start: (resolve: (value: T) => void, reject: (reason: unknown) => void) => void): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  pending.add(promise);
  void promise.then(() => pending.delete(promise), () => pending.delete(promise));
  try { start(resolve, reject); } catch (cause) { reject(cause); }
  return promise;
}

async function drain(pending: Set<Promise<unknown>>): Promise<void> {
  while (pending.size) await Promise.allSettled(pending);
}

export function openBoundClient(context: ServiceClientContext, factory: Factory): Promise<object> {
  try {
    const create = bindings.get(context);
    if (!create) invalid("Pass a source binding from scope.createContext(source) to createClient.");
    return create(factory);
  } catch (cause) { return Promise.reject(cause); }
}

type AuditBinding = { open: boolean; pending: Set<Promise<unknown>> };
type Client = {
  readonly pending: Set<Promise<unknown>>;
  readonly bindings: Set<AuditBinding>;
  readonly dispose?: () => PromiseLike<void>;
  disposal?: Promise<void>;
  view?: object;
  invalid?: boolean;
};

/** Create a shared execution scope. An audit sink, including a deliberate no-op, is required. */
export function createServiceScope(options: ServiceScopeOptions): ServiceScope {
  const sink = options.audit;
  if (typeof sink !== "function") invalid("A service audit sink is required.");
  const controller = new AbortController();
  let accepting = true, closing: Promise<void> | undefined;
  let failure: ServiceScope["auditFailure"];
  const creating = new Set<Promise<unknown>>();
  const recording = new Set<Promise<unknown>>();
  const owned = new Map<object, Client>();

  function admit(client?: Client): void {
    if (!accepting || client?.disposal) throw closed();
    if (failure) throw failed();
  }

  function contextFor(source: string, binding: AuditBinding): ServiceContext {
    return Object.freeze({ signal: controller.signal, audit(...args: [AuditEntry]) {
      return track<void>(binding.pending, (resolve, reject) => {
        if (!binding.open) throw closed();
        if (args.length !== 1) invalid("Audit requires exactly one entry.");
        // Keep audit admission during draining, including after a fault. The sink, not
        // the client gate, decides which final evidence it can durably acknowledge.
        const ack = track<void>(recording, (accept, refuse) => {
          function onReject(cause: unknown) {
            if (failure) { refuse(failed()); return; }
            failure = Object.freeze({ source, cause });
            controller.abort(failed());
            refuse(cause);
          }
          try {
            observe(sink(source, args[0]), () => accept(), onReject);
          } catch (cause) { onReject(cause); }
        });
        void ack.then(resolve, reject);
      });
    } });
  }

  function release(client: Client): Promise<void> {
    if (!client.disposal) {
      // Set the admission gate before entering user cleanup, even on a reentrant close.
      client.disposal = Promise.resolve().then(async () => {
        try { await client.dispose?.(); }
        finally {
          await drain(client.pending);
          for (const binding of client.bindings) binding.open = false;
          await Promise.all([...client.bindings].map(binding => drain(binding.pending)));
        }
      });
      void client.disposal.catch(() => {});
    }
    return client.disposal;
  }

  function own(raw: object, binding: AuditBinding): object {
    if (raw === null || typeof raw !== "object") invalid("Invalid service client.");
    const prototype = Object.getPrototypeOf(raw);
    if (prototype !== Object.prototype && prototype !== null) invalid("Invalid service client prototype.");
    const client = owned.get(raw);
    if (client) {
      if (client.disposal) throw closed();
      if (client.invalid) invalid("Invalid service client.");
      client.bindings.add(binding);
      return client.view!;
    }
    const descriptor = Object.getOwnPropertyDescriptor(raw, Symbol.asyncDispose);
    if (descriptor ? !("value" in descriptor) || typeof descriptor.value !== "function" : Symbol.asyncDispose in raw) {
      invalid("Invalid service client disposer.");
    }
    const state: Client = { pending: new Set(), bindings: new Set([binding]), invalid: true,
      dispose: descriptor && (() => Reflect.apply(descriptor.value, raw, [])) };
    owned.set(raw, state);
    const view: Record<PropertyKey, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(raw)) {
      if (key === Symbol.asyncDispose) continue;
      if (typeof key !== "string" || key === "then") invalid("Invalid service client member.");
      const field = Object.getOwnPropertyDescriptor(raw, key)!;
      if (!field.enumerable || !("value" in field) || typeof field.value !== "function") invalid("Invalid service client method.");
      const method = field.value;
      view[key] = (...args: unknown[]) => track<unknown>(state.pending, (resolve, reject) => {
        admit(state);
        // Start synchronously, with the receiver and argument capture of the native method.
        observe(Reflect.apply(method, raw, args), value => failure ? reject(failed()) : resolve(value), reject);
      });
    }
    Object.defineProperty(view, Symbol.asyncDispose, { value: () => release(state) });
    state.view = Object.freeze(view);
    state.invalid = false;
    return state.view;
  }

  function create(source: string, factory: Factory): Promise<object> {
    return track<object>(creating, (resolve, reject) => {
      admit();
      const binding: AuditBinding = { open: true, pending: new Set() };
      const onReject = (cause: unknown) => { binding.open = false; reject(cause); };
      try {
        observe<object>(factory(contextFor(source, binding)), raw => {
          try {
            const view = own(raw, binding);
            admit();
            resolve(view);
          } catch (cause) {
            // A handed-over root (even a malformed one) stays owned for finalization.
            if (!owned.get(raw)?.bindings.has(binding)) binding.open = false;
            reject(cause);
          } finally {
            const client = owned.get(raw);
            if (!accepting && client) release(client);
          }
        }, onReject);
      } catch (cause) { onReject(cause); }
    });
  }

  return Object.freeze({
    createContext(source: string): ServiceClientContext {
      if (typeof source !== "string" || !source.length) invalid("A nonempty service source is required.");
      const token = Object.freeze(Object.create(null)) as ServiceClientContext;
      bindings.set(token, factory => create(source, factory));
      return token;
    },
    get auditFailure() { return failure; },
    [Symbol.asyncDispose]() {
      if (!closing) {
        accepting = false;
        closing = Promise.resolve().then(async () => {
          for (const client of owned.values()) release(client);
          await drain(creating);
          const results = await Promise.allSettled([...owned.values()].map(release));
          owned.clear();
          await drain(recording);
          const errors = results.flatMap(result => result.status === "rejected" ? [result.reason as unknown] : []);
          if (errors.length) throw new AggregateError(failure ? [failed(), ...errors] : errors, "Service scope finalization failed.");
          if (failure) throw failed();
        });
        void closing.catch(() => {});
      }
      return closing;
    },
  });
}
