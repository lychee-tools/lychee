/** Contract for managed clients, operations, audit capture, and pure summaries. */
import type { JsonSchemaObject, SchemaValue } from "./schema.js";
import { openScopedClient, type AuditScope } from "./audit-scope.js";
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
/** Durable business evidence, separate from application logging. */
export type AuditEntry = Readonly<{ event: string; payload?: Record<string, unknown> }>;
/** Entry-only callback for code that needs acknowledgement but not the scope's signal. */
export type AuditCallback<TEntry extends AuditEntry = AuditEntry> = (this: void, entry: TEntry) => Promise<void>;
/** A source-bound audit function issued to an author factory. */
export interface Audit<TEntry extends AuditEntry = AuditEntry> {
  (this: void, entry: TEntry): Promise<void>;
  /** Aborts on audit acknowledgement failure, not on normal closure. */
  readonly signal: AbortSignal;
}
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
type ServiceMetadata<TClient extends object, A extends AuditEvents> = {
  readonly description: string;
  readonly audits: A & CheckedAuditEvents<A>;
  readonly summarizeAudit?: SummarizeAudit<JsonValue, AuditEntryOf<A>>;
  readonly operations?: { readonly [K in keyof TClient & string]?: Operation };
};

type CheckedClient<C> = {
  [K in keyof C as K extends typeof Symbol.asyncDispose ? never : K]:
    K extends string | number ? K extends "then" ? never
      : IsAny<C[K]> extends true ? never
        : Exclude<C[K], undefined> extends (...args: never[]) => infer R
          ? IsAny<R> extends true ? never : [R] extends [Promise<unknown>] ? C[K] : never
          : never
      : never;
};

/** The author supplies a factory and metadata; only createService makes them executable as a Service. */
export type ServiceDefinition<C extends object, A extends AuditEvents = NoAuditEvents> = ServiceMetadata<C, A> & {
  readonly clientFactory: (this: void, audit: Audit<AuditEntryOf<A>>) => Promise<C & CheckedClient<NoInfer<C>> & Partial<AsyncDisposable>>;
  readonly createClient?: never;
};

const managedService: unique symbol = Symbol.for("@lychee-tools/contract/service/1");
/** A managed Service with one public client creation entry point. */
export type Service<C extends object, A extends AuditEvents = NoAuditEvents> = ServiceMetadata<C, A> & {
  readonly [managedService]: true;
  readonly createClient: (this: void, scope: AuditScope, source: string) => Promise<{ [Symbol.asyncDispose](): Promise<void> } & C & CheckedClient<C>>;
};

/** Nominal runtime check independent of the loaded copy. Not a security boundary. */
export function isService(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  return Object.getOwnPropertyDescriptor(value, managedService)?.value === value;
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

// Validate the inferred client separately from the factory's contextual return type.
// Reading method result types during return inference can make inline methods circular.
type CheckClientFactory<C> = [C] extends [CheckedClient<C>] ? unknown : { readonly clientFactory: never };

// Preserve precise metadata, not the raw factory or an index that could reintroduce a reserved key.
type DefinitionMetadata<D> = {
  readonly [K in keyof D as "clientFactory" extends K ? never : "createClient" extends K ? never
    : number extends K ? never : symbol extends K ? never : K]: D[K];
};

/** Check declarations and capture the factory in a managed Service. Infer generics for literal declarations. */
export function createService<
  C extends object, const A extends AuditEvents = NoAuditEvents,
  const O extends object = never, const D extends object = Record<never, never>,
>(service: {
  readonly description: string;
  readonly audits: A & CheckedAuditEvents<NoInfer<A>>;
  readonly clientFactory: (this: void, audit: Audit<AuditEntryOf<NoInfer<A>>>) => Promise<C & Partial<AsyncDisposable>>;
  readonly createClient?: never;
  readonly summarizeAudit?: SummarizeAudit<JsonValue, AuditEntryOf<NoInfer<A>>>;
  readonly operations?: O & CheckedOperations<NoInfer<C>, NoInfer<O>>;
} & D & NoInfer<{ readonly audits: A }> & NoInfer<CheckClientFactory<C>>): DefinitionMetadata<D> & Omit<Service<C, A>, keyof DefinitionMetadata<D>>;
export function createService(definition: object): unknown {
  if (definition === null || typeof definition !== "object" || isService(definition)) {
    throw new TypeError("Pass a Service definition, not an executable Service, to createService.");
  }
  const descriptors = Object.getOwnPropertyDescriptors(definition);
  if (Object.hasOwn(descriptors, "createClient")) {
    throw new TypeError("A Service definition reserves createClient for the managed Service; supply clientFactory instead.");
  }
  const factory = Object.hasOwn(descriptors, "clientFactory") ? descriptors.clientFactory : undefined;
  if (!factory || !factory.enumerable || !("value" in factory) || typeof factory.value !== "function") {
    throw new TypeError("A Service definition requires an own enumerable clientFactory function.");
  }
  const create = factory.value;
  delete descriptors.clientFactory;
  descriptors.createClient = { enumerable: true, value: (scope: AuditScope, source: string) => openScopedClient(scope, source, create) };
  const service = Object.defineProperties(Object.create(null), descriptors) as object;
  Object.defineProperty(service, managedService, { value: service });
  return Object.freeze(service);
}
