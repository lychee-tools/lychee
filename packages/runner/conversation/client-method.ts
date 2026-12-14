import { isPromise } from "node:util/types";
import { argument } from "../value.ts";

/** Internal forwarding channel for scoped admission, separate from public method arguments. */
type Method = (...args: unknown[]) => unknown;
type Admit = () => void;
type Start = (invoke: () => unknown, admit?: Admit) => unknown;
const bindings = new WeakMap<Method, { invoke: Method; start: Start }>();

export function createScopedClientMethod(invoke: Method, start: Start): Method {
  const method: Method = (...args) => start(() => invoke(...args));
  bindings.set(method, { invoke, start });
  return method;
}

/** Capture at the raw call site, before the ownership queue can await or assimilate the result. */
export function invokeScopedClientMethod<T>(method: Method, args: unknown[], admit: Admit, capture: (value: unknown) => T): T | Promise<T> {
  const binding = bindings.get(method);
  argument(binding);
  return binding.start(() => {
    const returned = binding.invoke(...args);
    return isPromise(returned) ? Promise.prototype.then.call(returned, capture) : capture(returned);
  }, admit) as T | Promise<T>;
}
