import type { JsonValue } from "@lychee-tools/contract";
import { argument } from "../value.ts";

/** Internal forwarding channel for scoped admission, separate from public method arguments. */
type Method = (...args: unknown[]) => Promise<unknown>;
type Read = (...args: unknown[]) => Promise<JsonValue>;
type Admit = () => void;
type Start = <T>(invoke: () => Promise<T>, admit?: Admit) => Promise<T>;
const bindings = new WeakMap<Method, { invoke: Read; start: Start }>();

export function createScopedClientMethod(invoke: Read, start: Start): Method {
  const method: Method = (...args) => start(() => invoke(...args));
  bindings.set(method, { invoke, start });
  return method;
}

/** Validate the already detached fulfillment while retaining the child admission check. */
export function invokeScopedClientMethod<T>(method: Method, args: unknown[], admit: Admit, capture: (value: JsonValue) => T): Promise<T> {
  const binding = bindings.get(method);
  argument(binding);
  return binding.start(() => binding.invoke(...args).then(capture), admit);
}
