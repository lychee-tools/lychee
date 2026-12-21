import { Compile } from "typebox/compile";
import type { JsonSchemaObject, SchemaValue } from "@lychee-tools/contract";

/** Connect the internal validator's type guard to the structural schema, without changing the schema. */
export function compileSchema<const S extends JsonSchemaObject>(schema: S): { Check(value: unknown): value is SchemaValue<S> } {
  const validator = Compile(schema);
  return { Check(value: unknown): value is SchemaValue<S> { return validator.Check(value); } };
}
