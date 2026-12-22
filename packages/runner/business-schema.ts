/** Strict, independent draft-07 validators for safely captured Service schemas. */
import Ajv from "ajv";
import addFormats from "ajv-formats";
import type { JSONSchema7 } from "json-schema";
import { jsonEquality } from "./schema-equality.ts";
import { assertBusinessReferences } from "./schema-references.ts";

export function compileBusinessSchema(schema: JSONSchema7, localSchemaPositions: boolean) {
  if (Object.hasOwn(schema, "$async")) throw new Error("Async schema");
  const ajv = new Ajv({ strict: true, logger: false, ownProperties: true, coerceTypes: false, useDefaults: false, removeAdditional: false });
  addFormats(ajv); jsonEquality(ajv);
  if (localSchemaPositions) assertBusinessReferences(schema, ajv);
  return ajv.compile(schema);
}
