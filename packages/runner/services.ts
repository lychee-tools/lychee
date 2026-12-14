/** Dispose independent, owned client roots; their internal dependencies remain library-owned. */
import { isProxy } from "node:util/types";
import { argument } from "./value.ts";

/** Capture one own data-property disposer without reading getters or inherited values. */
export function clientMethods(client: object): Record<string, unknown> {
  const methods: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(client)) {
    if (key === Symbol.asyncDispose) continue;
    argument(typeof key === "string" && key.isWellFormed());
    const descriptor = Object.getOwnPropertyDescriptor(client, key)!;
    argument("value" in descriptor && descriptor.enumerable);
    methods[key] = descriptor.value;
  }
  return methods;
}

export function captureAsyncDisposable(client: object): AsyncDisposable | undefined {
  argument(client !== null && typeof client === "object" && !isProxy(client));
  const descriptor = Object.getOwnPropertyDescriptor(client, Symbol.asyncDispose);
  if (!descriptor) {
    argument(!(Symbol.asyncDispose in client));
    return undefined;
  }
  argument("value" in descriptor && typeof descriptor.value === "function" && !isProxy(descriptor.value));
  const dispose = descriptor.value;
  return { [Symbol.asyncDispose]() { return Reflect.apply(dispose, client, []) as PromiseLike<void>; } };
}

export async function settleServices(services: Iterable<AsyncDisposable>): Promise<unknown[]> {
  // Invoke every disposer before awaiting, including when a broken implementation throws synchronously.
  const attempts = [...new Set(services)].map(service => {
    try { return Promise.resolve(service[Symbol.asyncDispose]()); }
    catch (cause) { return Promise.reject(cause); }
  });
  const results = await Promise.allSettled(attempts);
  return results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
}
export async function disposeServices(services: Iterable<AsyncDisposable>): Promise<void> {
  const failures = await settleServices(services);
  if (failures.length) throw new AggregateError(failures, "Client disposal failed.");
}
