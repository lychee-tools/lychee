/** Shared JSONL schema and capture primitives, independent of record owners. */
import type { ServiceDefinitions } from "./types.ts";
import type { JsonSchema, JsonSchemaObject } from "@lychee-tools/contract";

export const closed = { additionalProperties: false } as const;
export const text = { type: "string" } as const;
export const nonempty = { ...text, pattern: "\\S" } as const;
export const natural = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
export const absent = { not: {} } as const;
export const identity = { ...text, pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}(?![\\s\\S])" } as const;
export const utcTime = { ...text,
  pattern: "^\\d{4}-\\d\\d-\\d\\dT(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d{3})?Z(?![\\s\\S])",
  format: "date-time",
} as const;

export const json = { $ref: "#/$defs/jsonValue" } as const;
export const jsonObject = { type: "object", patternProperties: { "^[\\s\\S]*$": json }, ...closed } as const;
export const definitions = {
  jsonValue: { anyOf: [{ type: "null" }, { type: "boolean" }, { type: "number" }, text, { type: "array", items: json }, jsonObject] },
} as const;
export const schemaOptions = { $schema: "http://json-schema.org/draft-07/schema#", $defs: definitions } as const;
export const logLevel = { enum: ["info", "warning", "error"] } as const;
const eventFields = { event: nonempty, callId: absent, message: absent, data: absent };
export const logFields = { level: logLevel, event: nonempty, callId: absent, payload: jsonObject };
export const toolLogFields = { ...logFields, callId: nonempty };
export const lifecycle = { callId: absent, message: absent };

export type SchemaProperties = Readonly<Record<string, JsonSchema>>;
export function objectSchema<const P extends SchemaProperties, const R extends readonly (keyof P & string)[], O extends JsonSchemaObject>(
  properties: P, required: R, options: O,
) {
  return { type: "object", required, properties, ...options } as const;
}

type RecordOwner = "runId" | "conversationId";
export const recordSequence = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;
/** Owner and discriminator stay specific; the sequence, timestamp and closed JSON definitions are shared. */
export function recordEntry<const Owner extends RecordOwner, const Kind extends string, const Fields extends SchemaProperties,
  const R extends readonly (keyof Fields & string)[], const Sequence extends JsonSchema>(
  owner: Owner, kind: Kind, sequence: Sequence, fields: Fields, required: R,
) {
  const identityField = { [owner]: identity } as Record<Owner, typeof identity>;
  return { type: "object", required: [owner, "sequence", "at", "type", ...required],
    properties: { ...identityField, sequence, at: utcTime, type: { type: "string", const: kind }, ...fields }, ...closed, $defs: definitions } as const;
}
export function serviceAuditEntry<const Owner extends RecordOwner>(owner: Owner, service: typeof text & Pick<JsonSchemaObject, "pattern"> = text) {
  return recordEntry(owner, "service.audit", recordSequence, { ...eventFields, payload: jsonObject, service }, ["event", "service"]);
}

/** Freeze schema trees, including reused public schema nodes. */
export function freezeSchema<T extends object>(schema: T, seen = new Set<object>()): T {
  if (seen.has(schema)) return schema;
  seen.add(schema);
  for (const child of Object.values(schema)) if (child !== null && typeof child === "object") freezeSchema(child, seen);
  return Object.freeze(schema);
}

// Distribute registry unions and keep the open envelope only for the unconstrained string registry.
export type WithServiceAudits<TRecord, TServices extends ServiceDefinitions> =
  TServices extends unknown ? [string, ServiceDefinitions] extends [keyof TServices, TServices] ? TRecord
    : Exclude<TRecord, { type: "service.audit" }> | {
      [K in keyof TServices & (string | number)]:
        Omit<Extract<TRecord, { type: "service.audit" }>, "service" | "event" | "payload">
        & { service: `${K}` }
        & Parameters<Parameters<NonNullable<TServices[K]>["clientFactory"]>[0]>[0];
    }[keyof TServices & (string | number)]
    : never;
