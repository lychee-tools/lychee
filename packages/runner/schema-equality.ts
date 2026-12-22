/** JSON equality for Ajv's literal/uniqueness assertions, independent of object prototypes.
 * Schemas and instances have already passed Runner's safe JSON capture. Unlike fast-deep-equal,
 * compare only JSON fields: constructor/valueOf/toString are data, never callable protocols. */
import type Ajv from "ajv";

function equal(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left)) return Array.isArray(right) && left.length === right.length && left.every((value, i) => equal(value, right[i]));
  if (Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key)
    && equal((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

/** Override only the standard equality assertions; schemas, capture and other Ajv rules stay intact. */
export function jsonEquality(ajv: Ajv): void {
  ajv.removeKeyword("const").addKeyword({ keyword: "const", errors: false,
    error: { message: "must be equal to constant" },
    compile: (literal: unknown) => (value: unknown) => equal(value, literal) });
  ajv.removeKeyword("enum").addKeyword({ keyword: "enum", schemaType: "array", errors: false,
    error: { message: "must be equal to one of the allowed values" },
    compile: (literals: unknown[]) => {
      if (!literals.length) throw new Error("enum must have non-empty array");
      return (value: unknown) => literals.some(literal => equal(value, literal));
    } });
  ajv.removeKeyword("uniqueItems").addKeyword({ keyword: "uniqueItems", type: "array", schemaType: "boolean", errors: false,
    error: { message: "must NOT have duplicate items" },
    compile: (unique: boolean) => (values: unknown[]) => {
      if (!unique) return true;
      const primitives = new Set<unknown>(), objects: object[] = [];
      for (const value of values) {
        if (value !== null && typeof value === "object") {
          if (objects.some(other => equal(value, other))) return false;
          objects.push(value);
        } else {
          if (primitives.has(value)) return false;
          primitives.add(value);
        }
      }
      return true;
    } });
}
