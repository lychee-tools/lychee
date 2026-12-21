/** Structural draft-07 schema vocabulary. Admission and validation belong to the executor. */
import type { JsonValue } from "./service.js";

type JsonLiteral = null | boolean | number | string | readonly JsonLiteral[] | { readonly [key: string]: JsonLiteral };
type SchemaType = "null" | "boolean" | "number" | "integer" | "string" | "array" | "object";
export type JsonSchema = JsonSchemaObject | boolean;
type SchemaMap = Readonly<Record<string, JsonSchema>>;
export interface JsonSchemaObject {
  readonly $schema?: string;
  readonly $id?: string;
  readonly $ref?: string;
  readonly $comment?: string;
  readonly $defs?: SchemaMap;
  readonly definitions?: SchemaMap;
  readonly title?: string;
  readonly description?: string;
  readonly default?: JsonLiteral;
  readonly examples?: readonly JsonLiteral[];
  readonly readOnly?: boolean;
  readonly writeOnly?: boolean;
  readonly deprecated?: boolean;
  readonly type?: SchemaType | readonly SchemaType[];
  readonly nullable?: boolean;
  readonly const?: JsonLiteral;
  readonly enum?: readonly JsonLiteral[];
  readonly properties?: SchemaMap;
  readonly required?: readonly string[];
  readonly additionalProperties?: JsonSchema;
  readonly patternProperties?: SchemaMap;
  readonly propertyNames?: JsonSchema;
  readonly dependencies?: Readonly<Record<string, JsonSchema | readonly string[]>>;
  readonly minProperties?: number;
  readonly maxProperties?: number;
  readonly items?: JsonSchema | readonly JsonSchema[];
  readonly additionalItems?: JsonSchema;
  readonly contains?: JsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly multipleOf?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly format?: string;
  readonly contentMediaType?: string;
  readonly contentEncoding?: string;
  readonly anyOf?: readonly JsonSchema[];
  readonly oneOf?: readonly JsonSchema[];
  readonly allOf?: readonly JsonSchema[];
  readonly not?: JsonSchema;
  readonly if?: JsonSchema;
  readonly then?: JsonSchema;
  readonly else?: JsonSchema;
}

type At<S, K extends PropertyKey> = K extends keyof S ? S[K] : never;
type RequiredKeys<S> = S extends { readonly required: readonly (infer K extends string)[] }
  ? string extends K ? never : K : never;
type Shape<P> = { [K in keyof P]: P[K] };
type ObjectValue<S, D extends unknown[], P = At<S, "properties">> =
  [P] extends [never] ? Dictionary<S, D> : keyof P extends never ? Dictionary<S, D> : Shape<
    { -readonly [K in keyof P as K extends RequiredKeys<S> ? K : never]-?: Project<P[K], D> } &
    { -readonly [K in keyof P as K extends RequiredKeys<S> ? never : K]?: Project<P[K], D> }
  >;
type Dictionary<S, D extends unknown[]> = S extends { readonly patternProperties: infer P extends object }
  ? Record<string, S extends { readonly additionalProperties: false } ? Project<P[keyof P], D> : JsonValue>
  : S extends { readonly additionalProperties: infer A } ? Record<string, Project<A, D>> : Record<string, JsonValue>;
type OfType<T, S, D extends unknown[]> = T extends "object" ? ObjectValue<S, D>
  : T extends "array" ? S extends { readonly items: infer I }
    ? I extends readonly unknown[] ? JsonValue[] : Project<I, D>[] : JsonValue[]
  : T extends "boolean" ? boolean : T extends "null" ? null : T extends "string" ? string
  : T extends "number" | "integer" ? number : JsonValue;
type MutableLiteral<V> = V extends object ? { -readonly [K in keyof V]: MutableLiteral<V[K]> } : V;
type Project<S, D extends unknown[], Next extends unknown[] = [0, ...D]> = D["length"] extends 16 ? JsonValue
  : 0 extends (1 & S) ? JsonValue
  : S extends false ? never
  : S extends { readonly not: infer N } ? [N] extends [true] ? never
    : N extends object ? keyof N extends never ? never : ProjectShape<S, Next> : ProjectShape<S, Next>
  : ProjectShape<S, Next>;
type ProjectShape<S, Next extends unknown[]> = S extends { readonly $ref: string } ? JsonValue
  : S extends { readonly const: infer V } ? MutableLiteral<V>
  : S extends { readonly enum: readonly (infer V)[] } ? MutableLiteral<V>
  : S extends { readonly anyOf: readonly (infer B)[] } | { readonly oneOf: readonly (infer B)[] } ? Project<B, Next>
  : S extends { readonly type: infer T }
    ? OfType<T extends readonly unknown[] ? T[number] : T, S, Next> | (true extends At<S, "nullable"> ? null : never)
    : JsonValue;

/** Structural approximation of schema-validated data. Runtime JSON Schema validation remains authoritative. */
export type SchemaValue<S extends JsonSchema> = Project<S, []>;
