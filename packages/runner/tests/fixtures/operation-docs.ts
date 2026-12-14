/** Authored operation declarations as documentation; test Runner capture separately. */
import type { JSONSchema7 } from "json-schema";
import type { Operation } from "@lychee-tools/contract";
export function documentation(operations: Readonly<Record<string, Operation>>) {
  return Object.entries(operations).map(([name, { description, kind, inputSchema, outputSchema }]) => ({
    name, description, kind,
    parameters: inputSchema as JSONSchema7,
    resultSchema: outputSchema as JSONSchema7,
  }));
}
