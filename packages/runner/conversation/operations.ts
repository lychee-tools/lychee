/** Capture one ordered operation inventory from the execution registry. */
import type { JSONSchema7 as JsonSchema } from "json-schema";
import { chatParameterLimits } from "@lychee-tools/contract";
import { argument, nonempty, object, properties } from "../value.ts";
import { error } from "../errors.ts";
import { captureService, type CapturedServices } from "../service-definitions.ts";
import { conversationJson, freezeJson } from "./json.ts";
import { compileToolSchema } from "./tools.ts";

function dataBag(value: unknown): Record<string, unknown> {
  argument(object(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)));
  const keys = Reflect.ownKeys(value);
  argument(keys.every((key): key is string => nonempty(key) && key.isWellFormed()));
  return properties(value, keys);
}

const reserved = new Set(("await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield eval arguments " +
  "__proto__ constructor prototype then toJSON managedWrites tools ALL_TOOLS console text image exit globalThis store load").split(" "));
const globals = new Set(("undefined NaN Infinity Object Function Array Number Boolean String Symbol BigInt Math JSON Date RegExp Error EvalError RangeError ReferenceError SyntaxError TypeError URIError AggregateError InternalError Promise Map Set WeakMap WeakSet WeakRef FinalizationRegistry Reflect Proxy Atomics SharedArrayBuffer ArrayBuffer DataView Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float16Array Float32Array Float64Array BigInt64Array BigUint64Array Iterator Intl parseInt parseFloat isNaN isFinite decodeURI decodeURIComponent encodeURI encodeURIComponent escape unescape queueMicrotask SuppressedError DisposableStack AsyncDisposableStack DOMException btoa atob performance").split(" "));
function identifier(value: string, namespace = false): void {
  argument(/^[A-Za-z_$][A-Za-z0-9_$]*(?![\s\S])/.test(value) && !reserved.has(value) && (!namespace || !globals.has(value)));
}
function schema(value: unknown, parameterLimits?: typeof chatParameterLimits): JsonSchema {
  const captured = conversationJson(value, parameterLimits?.bytes ?? 1_000_000, "INVALID_ARGUMENT", parameterLimits);
  argument(object(captured));
  freezeJson(captured); return captured as JsonSchema;
}
export interface CapturedOperation {
  readonly name: string;
  readonly description: string;
  readonly kind: "read" | "write";
  readonly parameters: JsonSchema & { type: "object" };
  readonly resultSchema: JsonSchema;
  readonly validateArguments: ReturnType<typeof compileToolSchema>;
  readonly validateResult: ReturnType<typeof compileToolSchema>;
  /** Original declaration identity, separate from the captured schema and display fields. */
  readonly authority: object;
}
export interface CapturedOperationSource {
  readonly name: string;
  readonly description: string;
  readonly methods: readonly CapturedOperation[];
}
function operations(input: unknown, source: string) {
  return Object.freeze(Object.entries(dataBag(input)).map(([name, value]): CapturedOperation => {
    try {
      const entry = properties(value, ["description", "kind", "inputSchema", "outputSchema"]);
      argument(nonempty(entry.description) && (entry.kind === "read" || entry.kind === "write"));
      if (entry.kind === "read") identifier(name);
      else argument(/^[A-Za-z_][A-Za-z0-9_]*(?![\s\S])/.test(name)
        && !["managedWrites", "__proto__", "constructor", "prototype", "then", "toJSON"].includes(name));
      const input = schema(entry.inputSchema, chatParameterLimits), resultSchema = schema(entry.outputSchema);
      argument(input.type === "object" && !Object.hasOwn(input, "$ref"));
      const parameters = input as JsonSchema & { type: "object" };
      return Object.freeze({ name, description: entry.description, kind: entry.kind, authority: value as object,
        parameters, resultSchema, validateArguments: compileToolSchema(parameters, true), validateResult: compileToolSchema(resultSchema) });
    } catch (cause) { throw error("INVALID_ARGUMENT", `conversation.operation.${source}.${name}`, cause); }
  }));
}
export function captureOperationRegistry(input: unknown): {
  chat: CapturedServices[string] | undefined;
  auxiliaryServices: CapturedServices; operationSources: Readonly<Record<string, CapturedOperationSource>>;
} {
  const definitions = dataBag(input);
  let chat: CapturedServices[string] | undefined;
  const auxiliaryServices: Record<string, CapturedServices[string]> = Object.create(null);
  const operationSources: Record<string, CapturedOperationSource> = Object.create(null);
  for (const [name, value] of Object.entries(definitions)) {
    const service = captureService(value, true);
    const field = Object.getOwnPropertyDescriptor(value, "operations");
    if (name === "chat") {
      argument(field === undefined);
      chat = service;
      continue;
    }
    auxiliaryServices[name] = service;
    if (!field) continue;
    argument(field.enumerable && "value" in field);
    const methods = operations(field.value, name);
    if (methods.length) identifier(name, true);
    operationSources[name] = Object.freeze({ name, description: service.description, methods });
  }
  return { chat, auxiliaryServices: Object.freeze(auxiliaryServices), operationSources: Object.freeze(operationSources) };
}
