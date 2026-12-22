import type { AuditEvents, JsonSchemaObject, SchemaValue } from "@lychee-tools/contract";
import { closed, ctime, effectsSchema, errorCode, operations, type Operation } from "./protocol.js";

const callId = {
  type: "string", minLength: 1,
  description: "Opaque correlation ID, generated as a UUID and shared by the request and response for one call.",
} as const;

function request<K extends Operation>(operation: K) {
  return {
    type: "object", ...closed,
    properties: { callId, operation: { const: operation }, request: operations[operation].inputSchema },
    required: ["callId", "operation", "request"],
  } as const;
}

function response<const O extends JsonSchemaObject, const S extends "completed" | "failed",
  const P extends Record<string, JsonSchemaObject>, const R extends readonly (keyof P & string)[]>(
  operation: O, status: S, properties: P, required: R,
) {
  return {
    type: "object", ...closed,
    properties: { callId, operation, status: { const: status }, ...properties },
    required: ["callId", "operation", "status", ...required],
  } as const;
}

const readCtime = { ...ctime, description: "Source's POSIX status-change time from the stable read, in UTC with nine fractional digits." } as const;
const completedEffects = {
  ...effectsSchema, properties: {
    ...effectsSchema.properties,
    uncertain: { ...effectsSchema.properties.uncertain, maxItems: 0 },
  },
} as const;

export const audits = {
  "pdf.request": {
    description: "A validated relative request was submitted for acknowledgement before operation I/O. Omitted read pages requests the original bytes. A request alone does not establish an outcome.",
    payloadSchema: {
      type: "object",
      oneOf: [request("countPages"), request("read"), request("split"), request("extract"), request("merge")],
    },
  },
  "pdf.response": {
    description: "The operation completed or failed after its request was acknowledged. Writes report confirmed and uncertain effects even on failure; reads do not report effects. Missing response evidence does not prove there were no effects.",
    payloadSchema: {
      type: "object",
      oneOf: [
        response({ const: "countPages" }, "completed", {
          totalPages: { ...operations.countPages.outputSchema.properties.totalPages, description: "Number of physical pages in the source." },
          ctime: readCtime,
        }, ["totalPages", "ctime"]),
        response({ const: "read" }, "completed", { ctime: readCtime }, ["ctime"]),
        response({ const: "split" }, "completed", {
          effects: {
            ...completedEffects, properties: {
              ...completedEffects.properties, created: { ...completedEffects.properties.created, minItems: 2 },
            },
          },
        }, ["effects"]),
        response({ enum: ["extract", "merge"] }, "completed", {
          effects: {
            ...completedEffects, properties: {
              ...completedEffects.properties, created: { ...completedEffects.properties.created, minItems: 1, maxItems: 1 },
            },
          },
        }, ["effects"]),
        response({ enum: ["countPages", "read"] }, "failed", { code: errorCode }, ["code"]),
        response({ enum: ["split", "extract", "merge"] }, "failed", { code: errorCode, effects: effectsSchema }, ["code", "effects"]),
      ],
    },
  },
} as const satisfies AuditEvents;

// Project the public entry type using SchemaValue, which is available at the existing Contract peer floor.
export type PdfAuditEntry = {
  [Event in keyof typeof audits]: Readonly<{ event: Event; payload: SchemaValue<(typeof audits)[Event]["payloadSchema"]> }>;
}[keyof typeof audits];
