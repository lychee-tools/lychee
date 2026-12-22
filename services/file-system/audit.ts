import type { AuditEvents, JsonSchemaObject, SchemaValue } from "@lychee-tools/contract";
import { closed, effectsSchema, errorCode, operations, timestamp, type OperationName } from "./protocol.js";

const callId = {
  type: "string", minLength: 1,
  description: "Opaque correlation ID, generated as a UUID and shared by the request and response for one call.",
} as const;

function request<K extends OperationName>(operation: K) {
  const schema = operations[operation].inputSchema;
  return {
    ...schema,
    properties: { callId, operation: { const: operation }, ...schema.properties },
    required: ["callId", "operation", ...schema.required],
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

export const audits = {
  "file-system.request": {
    description: "A validated relative request was submitted for acknowledgement before operation I/O. Omitted parents has the same behavior as false. A request alone does not establish an outcome.",
    payloadSchema: {
      type: "object",
      oneOf: [request("list"), request("delete"), request("move"), request("createDirectory")],
    },
  },
  "file-system.response": {
    description: "The operation completed or failed after its request was acknowledged. Only createDirectory reports path-level effects; an IO_FAILED move or delete can have unconfirmed effects. Missing response evidence does not prove there were no effects.",
    payloadSchema: {
      type: "object",
      oneOf: [
        response({ const: "list" }, "completed", {
          entryCount: {
            type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
            description: "Number of entries returned, not a snapshot of the directory.",
          },
        }, ["entryCount"]),
        response({ const: "move" }, "completed", {
          ctime: { ...timestamp, description: "Destination's POSIX status-change time observed after rename, in UTC with nine fractional digits." },
        }, ["ctime"]),
        response({ const: "delete" }, "completed", {}, []),
        response({ const: "createDirectory" }, "completed", {
          effects: {
            ...effectsSchema,
            properties: { ...effectsSchema.properties, uncertain: { ...effectsSchema.properties.uncertain, maxItems: 0 } },
          },
        }, ["effects"]),
        response({ enum: ["list", "move", "delete"] }, "failed", { code: errorCode }, ["code"]),
        response({ const: "createDirectory" }, "failed", { code: errorCode, effects: effectsSchema }, ["code", "effects"]),
      ],
    },
  },
} as const satisfies AuditEvents;

// Project the public entry type using SchemaValue, which is available at the existing Contract peer floor.
export type FileSystemAuditEntry = {
  [Event in keyof typeof audits]: Readonly<{ event: Event; payload: SchemaValue<(typeof audits)[Event]["payloadSchema"]> }>;
}[keyof typeof audits];
