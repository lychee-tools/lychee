/** Bounded descriptor-only request snapshots; no getters, hooks, proxies or coercion. */
import { isProxy } from "node:util/types";
import { PdfError } from "./protocol.js";
export function argument(ok: unknown): asserts ok { if (!ok) throw new PdfError("INVALID_REQUEST"); }
export function capture(value: unknown): unknown {
  let nodes = 0, chars = 0;
  function visit(value: unknown, depth: number): unknown {
    argument(++nodes <= 1000 && depth <= 8);
    if (typeof value === "string") { chars += value.length; argument(value.isWellFormed() && chars <= 1_000_000); return value; }
    if (typeof value === "number") { argument(Number.isFinite(value)); return value; }
    if (value === null || typeof value === "boolean") return value;
    argument(value && typeof value === "object" && !isProxy(value));
    const array = Array.isArray(value);
    argument(array ? Object.getPrototypeOf(value) === Array.prototype : [Object.prototype, null].includes(Object.getPrototypeOf(value)));
    const keys = Reflect.ownKeys(value);
    argument(keys.length <= 100);
    const result: Record<string, unknown> | unknown[] = array ? [] : Object.create(null);
    if (array) argument(value.length <= 100 && keys.length === value.length + 1);
    for (const key of keys) {
      if (array && key === "length") continue;
      argument(typeof key === "string" && key !== "__proto__" && key !== "toJSON");
      chars += key.length; argument(chars <= 1_000_000 && (array || key.isWellFormed()));
      const field = Object.getOwnPropertyDescriptor(value,key)!; argument(field.enumerable && "value" in field);
      if (array) argument(/^(0|[1-9]\d*)$/.test(key) && Number(key) < value.length);
      Object.defineProperty(result, key, { value: visit(field.value, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return result;
  }
  return visit(value, 0);
}
