/** Runner-specific native handoff checks; Contract owns admission, methods, and cleanup. */
import { isPromise, isProxy } from "node:util/types";
import { createClient, type AuditEntry, type AuditScope } from "@lychee-tools/contract";
import { argument } from "./value.ts";
import { error } from "./errors.ts";

/** Capture raw identity at the factory boundary without exposing it to Job/tool code. */
export async function acquireService<C extends object, E extends AuditEntry>(
  service: Parameters<typeof createClient<C, E>>[0]["service"],
  scope: AuditScope, source: string, owned: AsyncDisposable[], roots: WeakSet<object>, options?: {
    onFactoryFailure?: () => void;
    capture?: (name: string, result: unknown) => unknown;
  },
): Promise<{ client: C & AsyncDisposable; raw: C; methods: ReadonlyMap<string, unknown> }> {
  let raw!: C;
  let invalidMembers = false, handedOff = false;
  const factory = service.clientFactory;
  const methods = new Map<string, unknown>();
  const client = await createClient<C, E>({ scope, source, service: { ...service, clientFactory(audit) {
    let created: ReturnType<typeof factory>;
    try { created = factory(audit); }
    catch (cause) { options?.onFactoryFailure?.(); throw cause; }
    argument(isPromise(created) && !isProxy(created));
    return Promise.prototype.then.call(created, (value: Awaited<typeof created>) => {
      argument(value !== null && typeof value === "object" && !isProxy(value));
      if (roots.has(value)) throw error("INVALID_ARGUMENT", "services", new Error("A client factory handed over a previously owned client."));
      roots.add(value);
      raw = value;
      const prototype = Object.getPrototypeOf(value);
      argument(prototype === null || prototype === Object.prototype);
      const descriptors = Object.getOwnPropertyDescriptors(value);
      const disposer = Object.getOwnPropertyDescriptor(value, Symbol.asyncDispose);
      argument(disposer ? !isProxy(disposer.value) : !(Symbol.asyncDispose in value));
      // Hand off a cleanup-only client for invalid business descriptors. Otherwise Contract
      // would wait for this disposer before Runner can start disposing its siblings.
      invalidMembers = Reflect.ownKeys(descriptors).some(key => {
        if (key === Symbol.asyncDispose) return false;
        const field = Reflect.get(descriptors, key) as PropertyDescriptor;
        return typeof key !== "string" || !key.isWellFormed() || key === "then"
          || !field.enumerable || !("value" in field) || typeof field.value !== "function" || isProxy(field.value);
      });
      // Hand off a stable descriptor snapshot so Contract and Runner's raw-identity checks
      // agree even if the author replaces a method between Promise reactions.
      const snapshot = Object.create(null);
      for (const key of Reflect.ownKeys(descriptors)) {
        if (invalidMembers && key !== Symbol.asyncDispose) continue;
        const field = Reflect.get(descriptors, key) as PropertyDescriptor;
        if ("value" in field && typeof field.value === "function") {
          const method = field.value;
          if (typeof key === "string") methods.set(key, method);
          field.value = key === Symbol.asyncDispose ? () => {
            // Contract can close a late client before handoff on an ACK fault. Start the
            // earlier clients too; Runner will await the same idempotent closes on unwind.
            if (!handedOff) void settleServices(owned);
            return Reflect.apply(method, value, []);
          } : options?.capture && typeof key === "string"
            ? (...args: unknown[]) => options.capture!(key, Reflect.apply(method, value, args))
            : (...args: unknown[]) => Reflect.apply(method, value, args);
        }
        Object.defineProperty(snapshot, key, field);
      }
      return snapshot;
    }, (cause: unknown) => { options?.onFactoryFailure?.(); throw cause; }) as ReturnType<typeof factory>;
  } } });
  handedOff = true;
  owned.push(client);
  if (invalidMembers) throw error("INVALID_ARGUMENT", "services");
  return { client, raw, methods };
}

export async function settleServices(services: readonly AsyncDisposable[]): Promise<unknown[]> {
  // Stop admission to every client before yielding to native cleanup.
  const results = await Promise.allSettled(services.map(service => service[Symbol.asyncDispose]()));
  return results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
}
export async function disposeServices(services: readonly AsyncDisposable[]): Promise<void> {
  const failures = await settleServices(services);
  if (failures.length) throw new AggregateError(failures, "Client disposal failed.");
}
