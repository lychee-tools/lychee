/** A deliberately small, JSONSchema7-compatible generation profile shared by both Codex adapters. */
interface Annotations {
  title?: string;
  description?: string;
  $defs?: Record<string, ParameterSchema>;
}

interface Typed extends Annotations {
  anyOf?: never;
  $ref?: never;
}

type Literals<T> =
  | { enum?: T[]; const?: never }
  | { const: T; enum?: never };

/** Closed whole-root object. `required` may be omitted only for empty properties. */
interface NativeObject extends Typed {
  type: "object";
  properties: Record<string, ParameterSchema>;
  required?: string[];
  additionalProperties: false;
  enum?: never;
  const?: never;
}

/** Own enumerable document fields, also assignable to the opaque wire object. */
export type ParametersSchema = { [K in keyof NativeObject]: NativeObject[K] };

/** Recursive schemas for property values, items, union branches and definitions. */
export type ParameterSchema =
  | ParametersSchema
  | (Typed & Literals<string> & {
      type: "string";
      minLength?: number;
      maxLength?: number;
      pattern?: string;
      format?: "date" | "date-time";
    })
  | (Typed & Literals<number> & {
      type: "number" | "integer";
      minimum?: number;
      maximum?: number;
      exclusiveMinimum?: number;
      exclusiveMaximum?: number;
      multipleOf?: number;
    })
  | (Typed & Literals<boolean> & { type: "boolean" })
  | (Typed & Literals<null> & { type: "null" })
  | (Typed & {
      type: "array";
      items: ParameterSchema;
      minItems?: number;
      maxItems?: number;
      enum?: never;
      const?: never;
    })
  | (Annotations & {
      anyOf: ParameterSchema[];
      type?: never;
      $ref?: never;
      enum?: never;
      const?: never;
    })
  | (Annotations & {
      $ref: string;
      type?: never;
      anyOf?: never;
      enum?: never;
      const?: never;
    });
