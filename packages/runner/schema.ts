/** Shared JSONL schema and capture primitives, independent of record owners. */
import { Type, type TProperties, type TSchema } from "typebox";
import type { ServiceDefinitions } from "./types.ts";
import type { JsonValue } from "@lychee-tools/contract";

export const closed = { additionalProperties: false } as const;
export const text = Type.String();
export const nonempty = Type.String({ pattern: "\\S" });
export const natural = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
export const absent = Type.Optional(Type.Never());
export const identity = Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}(?![\\s\\S])" });
export const utcTime = Type.String({
  pattern: "^\\d{4}-\\d\\d-\\d\\dT(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d{3})?Z(?![\\s\\S])",
  format: "date-time",
});

export const json = Type.Unsafe<JsonValue>(Type.Ref("#/$defs/jsonValue"));
export const jsonObject = Type.Record(Type.String({ pattern: "^[\\s\\S]*$" }), json, closed);
export const definitions = {
  jsonValue: Type.Union([Type.Null(), Type.Boolean(), Type.Number(), text, Type.Array(json), jsonObject]),
};
export const schemaOptions = { $schema: "http://json-schema.org/draft-07/schema#", $defs: definitions };
export const logLevel = Type.Enum(["info", "warning", "error"]);
const eventFields = { event: nonempty, callId: absent, message: absent, data: absent };
export const logFields = { level: logLevel, event: nonempty, callId: absent, payload: Type.Optional(jsonObject) };
export const toolLogFields = { ...logFields, callId: nonempty };
export const lifecycle = { callId: absent, message: absent };

type RecordOwner = "runId" | "conversationId";
export const recordSequence = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
/** Owner and discriminator stay specific; the sequence, timestamp and closed JSON definitions are shared. */
export function recordEntry<const Owner extends RecordOwner, const Kind extends string, Fields extends TProperties,
  Sequence extends TSchema = typeof recordSequence>(owner: Owner, kind: Kind, fields: Fields, sequence?: Sequence) {
  const identityField = { [owner]: identity } as Record<Owner, typeof identity>;
  return Type.Object({ ...identityField, sequence: (sequence ?? recordSequence) as Sequence, at: utcTime, type: Type.Literal(kind), ...fields },
    { ...closed, $defs: definitions });
}
export function serviceAuditEntry<const Owner extends RecordOwner>(owner: Owner, service = text) {
  return recordEntry(owner, "service.audit", { ...eventFields, payload: Type.Optional(jsonObject), service });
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
        & Parameters<Parameters<NonNullable<TServices[K]>["createClient"]>[0]>[0];
    }[keyof TServices & (string | number)]
    : never;
