/** Validate authored test fixtures without projecting or changing their original bytes. */
import type { JSONSchema7 } from "json-schema";
import { assertNativeParameterProfile } from "../../strict-schema.ts";
import type { ParametersSchema } from "../../strict-schema-types.ts";

export { assertNativeParameterProfile };
export type { ParametersSchema };
export function nativeParameterFixture<T extends JSONSchema7>(schema: T): T & ParametersSchema {
  assertNativeParameterProfile(schema);
  return schema;
}
