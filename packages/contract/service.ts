/** Structural contract for scoped clients, operations, audit capture, and pure summaries. */
import type { JsonSchemaObject, SchemaValue } from "./schema.js";
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
/** Awaited, identity-bound client audit capture, separate from application logging. */
export type AuditEntry = Readonly<{ event: string; payload?: Record<string, unknown> }>;
export type AuditCallback<TEntry extends AuditEntry = AuditEntry> = (this: void, entry: TEntry) => Promise<void>;
/** A named audit fact, with a schema only when the entry carries a payload. */
export interface AuditEvent {
  readonly description: string;
  readonly payloadSchema?: JsonSchemaObject;
}
export type AuditEvents = Readonly<Record<string, AuditEvent>>;

type DeclaredEntry<K extends string, V extends AuditEvent> = V extends { readonly payloadSchema: infer S extends JsonSchemaObject }
  ? [SchemaValue<S>] extends [Record<string, unknown>]
    ? [SchemaValue<S>] extends [never] ? never : Readonly<{ event: K; payload: SchemaValue<S> }>
    : never
  : "payloadSchema" extends keyof V ? never : Readonly<{ event: K; payload?: never }>;
/** Project a literal Service audit declaration to its union of entries, discriminated by event. */
export type AuditEntryOf<A extends AuditEvents> = {
  [K in keyof A & string]: DeclaredEntry<K, A[K]>;
}[keyof A & string];

/** Summarize the recorded entries for one source. */
export type SummarizeAudit<TSummary extends JsonValue = JsonValue, TEntry extends AuditEntry = AuditEntry> =
  (this: void, entries: AsyncIterable<TEntry>) => Promise<TSummary>;
/** An author-declared, single-object client operation. */
export interface Operation<TInput extends JsonSchemaObject = JsonSchemaObject, TOutput extends JsonSchemaObject = JsonSchemaObject> {
  readonly description: string;
  readonly kind: "read" | "write";
  readonly inputSchema: TInput;
  readonly outputSchema: TOutput;
}
/** A configured definition creates a scoped client; statistics remain pure. */
export interface Service<TClient extends object, A extends AuditEvents = NoAuditEvents> {
  readonly description: string;
  readonly audits: A & CheckedAuditEvents<A>;
  readonly createClient: (this: void, audit: AuditCallback<AuditEntryOf<A>>) => Promise<TClient & Partial<AsyncDisposable>>;
  readonly summarizeAudit?: SummarizeAudit<JsonValue, AuditEntryOf<A>>;
  readonly operations?: { readonly [K in keyof TClient & string]?: Operation };
}

type IsAny<T> = 0 extends (1 & T) ? true : false;
// A root type of object excludes scalar and array branches even when a combinator is broad.
type RequestValue<S extends JsonSchemaObject> = Exclude<Extract<SchemaValue<S>, object>, readonly unknown[]>;
type Check<F, V> = [F] extends [(...args: infer A) => infer R]
  ? [V] extends [Operation<infer I, infer O>]
    ? IsAny<I | O | A[0] | SchemaValue<I> | SchemaValue<O> | Awaited<R>> extends true ? never
      : [I] extends [{ readonly type: "object"; readonly $ref?: never }]
        ? [RequestValue<I>] extends [never] ? never
          : [[RequestValue<I>]] extends [A]
            ? [Awaited<R>] extends [SchemaValue<O>] ? V : never
            : never
        : never
    : never
  : never;
type CheckedOperations<C, O extends object> = {
  [K in keyof O]: K extends keyof C & string
    ? K extends "managedWrites" | "__proto__" | "constructor" | "prototype" | "then" | "toJSON" ? never
      : IsAny<C[K]> extends true ? never : Check<C[K], O[K]>
    : never;
};

// Plain `{}` would also accept a nonempty map under structural typing.
type NoAuditEvents = Readonly<Record<PropertyKey, never>>;
type CheckedAuditEvents<A extends AuditEvents> = keyof A extends never ? NoAuditEvents
  : [A] extends [NoAuditEvents] ? A
  : string extends keyof A ? never : {
    [K in keyof A]-?: K extends string
      ? [DeclaredEntry<K, A[K]>] extends [never] ? never : A[K]
      : never;
  };

/** Check declarations and return the exact definition unchanged. Infer generic arguments when declaring operations or audit events. */
export function defineService<
  C extends object, const A extends AuditEvents = NoAuditEvents,
  const O extends object = never, const D extends object = Record<never, never>,
>(service: {
  readonly description: string;
  readonly audits: A & CheckedAuditEvents<NoInfer<A>>;
  readonly createClient: Service<C, NoInfer<A>>["createClient"];
  readonly summarizeAudit?: SummarizeAudit<JsonValue, AuditEntryOf<NoInfer<A>>>;
  readonly operations?: O & CheckedOperations<NoInfer<C>, NoInfer<O>>;
} & D & NoInfer<{ readonly audits: A }>): D & Omit<Service<C, A>, keyof D>;
export function defineService(service: unknown): unknown { return service; }
