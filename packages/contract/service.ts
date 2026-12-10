/** Structural contract for scoped clients, operations, audit capture, and pure summaries. */
import type { Static, TSchema } from "typebox";
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
/** Awaited, identity-bound client audit capture, separate from application logging. */
export type AuditEntry = Readonly<{ event: string; payload?: Record<string, unknown> }>;
export type AuditCallback<TEntry extends AuditEntry = AuditEntry> = (this: void, entry: TEntry) => Promise<void>;
/** Summarize the validated entries for one source. */
export type SummarizeAudit<TSummary extends JsonValue = JsonValue, TEntry extends AuditEntry = AuditEntry> =
  (this: void, entries: AsyncIterable<TEntry>) => Promise<TSummary>;
/** An author-declared, single-object client operation. */
export interface Operation<TInput extends TSchema = TSchema, TOutput extends TSchema = TSchema> {
  readonly description: string;
  readonly kind: "read" | "write";
  readonly inputSchema: TInput;
  readonly outputSchema: TOutput;
}
/** A configured definition creates a scoped client; statistics remain pure. */
export interface Service<TClient extends object, TEntry extends AuditEntry = AuditEntry> {
  readonly description: string;
  readonly createClient: (this: void, audit: AuditCallback<TEntry>) => Promise<TClient & Partial<AsyncDisposable>>;
  readonly summarizeAudit?: SummarizeAudit<JsonValue, TEntry>;
  readonly operations?: { readonly [K in keyof TClient & string]?: Operation };
}

// TypeBox's TSchema is empty; check for concrete builder metadata on the root.
type ConcreteSchema = TSchema & ({ readonly "~kind": string } | { readonly "~unsafe": unknown });
type IsAny<T> = 0 extends (1 & T) ? true : false;
type Check<F, V> = [F] extends [(...args: infer A) => infer R]
  ? [V] extends [Operation<infer I, infer O>]
    ? IsAny<I | O | A[0] | Static<I> | Static<O> | Awaited<R>> extends true ? never
      : [I, O] extends [ConcreteSchema, ConcreteSchema]
        ? [Static<I>] extends [never] ? never
          : [Static<I>] extends [object]
            ? [Extract<Static<I>, readonly unknown[]>] extends [never]
              ? [[Static<I>]] extends [A]
                ? [Awaited<R>] extends [Static<O>] ? V : never
                : never
              : never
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

/** Check independently typed methods against their schemas; return the exact definition unchanged.
 * Infer the declaration when exposing operations. A partial explicit type argument list can only define a programmatic Service. */
export function defineService<
  C extends object, E extends AuditEntry = AuditEntry,
  const O extends object = never, const D extends object = Record<never, never>,
>(service: {
  readonly description: string;
  readonly createClient: Service<C, E>["createClient"];
  readonly summarizeAudit?: SummarizeAudit<JsonValue, NoInfer<E>>;
  readonly operations?: O & CheckedOperations<NoInfer<C>, NoInfer<O>>;
} & D): D & Omit<Service<C, E>, keyof D>;
export function defineService(service: unknown): unknown { return service; }
