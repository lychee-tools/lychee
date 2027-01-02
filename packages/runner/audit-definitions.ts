/** Runtime admission of Service audit declarations and of detached audit facts. */
import type { AuditEntry, AuditEvents } from "@lychee-tools/contract";
import type { JSONSchema7 } from "json-schema";
import { compileBusinessSchema } from "./business-schema.ts";
import { error } from "./errors.ts";
import { argument, copyJson, nonempty, object, properties } from "./value.ts";

type PayloadCheck = (value: unknown) => boolean;
export type AuditValidator = (entry: AuditEntry) => boolean;

function declaresObject(schema: unknown): boolean {
  if (!object(schema)) return false;
  const { type } = schema;
  if (type === "object" || (Array.isArray(type) && type.length === 1 && type[0] === "object") || object(schema.const)) return true;
  if (Array.isArray(schema.enum)) return schema.enum.length > 0 && schema.enum.every(object);
  const branches = schema.anyOf ?? schema.oneOf;
  if (!Array.isArray(branches)) return false;
  const possible = branches.filter(branch => branch !== false);
  return possible.length > 0 && possible.every(declaresObject);
}

export function captureAuditDeclaration(definition: object): { audits: AuditEvents; validateAudit: AuditValidator } {
  try {
    const field = Object.getOwnPropertyDescriptor(definition, "audits");
    argument(field && field.enumerable && "value" in field);
    const audits = copyJson(field.value, "INVALID_ARGUMENT", "audit.schema", { depth: 128, nodes: 100_000, bytes: 1_000_000 });
    argument(object(audits));
    const checks = new Map<string, PayloadCheck | null>();
    for (const [event, value] of Object.entries(audits)) {
      argument(nonempty(event));
      const { description, payloadSchema } = properties(value, ["description", "payloadSchema"]);
      argument(nonempty(description));
      if (payloadSchema === undefined) { checks.set(event, null); continue; }
      argument(declaresObject(payloadSchema));
      const validate = compileBusinessSchema(payloadSchema as JSONSchema7, true);
      checks.set(event, payload => validate(payload) === true);
    }
    const validateAudit: AuditValidator = ({ event, payload }) => {
      const check = checks.get(event);
      return check === null ? payload === undefined : !!check && object(payload) && check(payload);
    };
    // Every event and schema above is validated against the detached declaration.
    return { audits: audits as unknown as AuditEvents, validateAudit };
  } catch {
    // Compiler messages may contain schema literals and property names.
    throw error("INVALID_ARGUMENT", "audit.schema");
  }
}

export function validateAudit(check: AuditValidator | undefined, entry: AuditEntry, code: "INVALID_ARGUMENT" | "INVALID_DATA"): void {
  try { if (check?.(entry)) return; } catch { /* Do not expose schema or payload details. */ }
  throw error(code, "audit.entry");
}
