/** CredentialStore is supplied by the host; each client owns the lifetime of its SDK storage calls. */
import { isProxy } from "node:util/types";
import type { CredentialStore } from "@earendil-works/pi-ai";
import { LlmCallError, publicError } from "../errors.ts";
export type { CredentialStore } from "@earendil-works/pi-ai";

export function captureCredentials(store: unknown): CredentialStore {
  const invalid = () => new TypeError("Service credentials must be a CredentialStore.");
  if (!store || typeof store !== "object") throw invalid();

  function method<K extends keyof CredentialStore>(name: K): CredentialStore[K] {
    for (let cursor: object | null = store as object; cursor !== null; cursor = Object.getPrototypeOf(cursor)) {
      if (isProxy(cursor)) throw invalid();
      const descriptor = Object.getOwnPropertyDescriptor(cursor, name);
      if (!descriptor) continue;
      if (typeof descriptor.value !== "function") throw invalid();
      const invoke = descriptor.value;
      return ((...args: unknown[]) => Reflect.apply(invoke, store, args)) as CredentialStore[K];
    }
    throw invalid();
  }
  return Object.freeze({ read: method("read"), list: method("list"), modify: method("modify"), delete: method("delete") });
}

export function observeCredentials(store: CredentialStore, observe: <T>(invoke: () => Promise<T>, cleanup?: boolean) => Promise<T>): CredentialStore {
  const run = <T>(invoke: () => Promise<T>) => observe(async () => {
    try { return await invoke(); }
    catch (cause) {
      // Preserve cleanup failure on disposal, without retaining any host error details.
      if (cause instanceof AggregateError) void observe(async () => { throw new Error("Credential storage cleanup failed."); }, true).catch(() => {});
      throw new LlmCallError("AUTHENTICATION", publicError("AUTHENTICATION").message);
    }
  });
  return {
    read: (...args) => run(() => store.read(...args)),
    list: (...args) => run(() => store.list(...args)),
    modify: (...args) => run(() => store.modify(...args)),
    delete: (...args) => run(() => store.delete(...args)),
  };
}
