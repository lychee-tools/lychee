import type { JsonSchemaObject } from "@lychee-tools/contract";

export const text = { type: "string" } as const;
export const number = { type: "number" } as const;
export const boolean = { type: "boolean" } as const;
export const object = { type: "object" } as const;

export function payload<const P extends Record<string, JsonSchemaObject>, const R extends readonly (keyof P & string)[]>(properties: P, required: R) {
  return { type: "object", properties, required } as const;
}
export function event<const S extends JsonSchemaObject>(description: string, payloadSchema: S) {
  return { description, payloadSchema };
}
