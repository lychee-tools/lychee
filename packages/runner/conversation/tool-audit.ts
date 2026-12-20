/** Descriptor-safe tool configuration and post-audit ownership checks. */
import { isProxy } from "node:util/types";
const CHAT_SOURCE = "chat";
import { argument, nonempty, object, properties } from "../value.ts";
export function dataBag(value: unknown): Record<string, unknown> {
  argument(object(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)));
  const keys = Reflect.ownKeys(value);
  argument(keys.every((key): key is string => nonempty(key) && key.isWellFormed()));
  return properties(value, keys);
}
export function dataArray(value: unknown, maxLength = Infinity): unknown[] {
  argument(Array.isArray(value) && !isProxy(value) && Object.getPrototypeOf(value) === Array.prototype && value.length <= maxLength);
  const fields = Object.getOwnPropertyDescriptors(value);
  argument(Reflect.ownKeys(fields).length === value.length + 1);
  return Array.from({ length: value.length }, (_, i) => {
    const field = fields[String(i)]; argument(field && field.enumerable && "value" in field); return field.value;
  });
}
export function strings(value: unknown): readonly string[] {
  const values = dataArray(value);
  argument(values.every((entry): entry is string => nonempty(entry) && entry.isWellFormed()));
  return Object.freeze(values);
}
export function captureToolAudit(input: unknown): Readonly<Record<string, readonly string[]>> {
  const rules: Record<string, readonly string[]> = Object.create(null);
  if (input !== undefined) {
    const fields = properties(input, ["recheckAfterAck"]);
    if (Object.hasOwn(fields, "recheckAfterAck")) {
      for (const [source, events] of Object.entries(dataBag(fields.recheckAfterAck))) {
        argument(source !== CHAT_SOURCE);
        rules[source] = strings(events);
      }
    }
  }
  return Object.freeze(rules);
}
