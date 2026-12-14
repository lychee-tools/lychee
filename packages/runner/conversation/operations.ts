/** Capture one ordered operation inventory from the execution registry and host policy. */
import { isProxy } from "node:util/types";
import type { JSONSchema7 as JsonSchema } from "json-schema";
import { chatParameterLimits } from "@lychee-tools/contract";
const CHAT_SOURCE = "chat";
import { argument, nonempty, object, properties } from "../value.ts";
import { error } from "../errors.ts";
import { captureService, type CapturedServices } from "../service-definitions.ts";
import { dataBag, strings } from "./tool-audit.ts";
import { conversationJson, freezeJson } from "./json.ts";
import { compileToolSchema } from "./tools.ts";
import type { AgentSourcePolicy, SourceLimit } from "./types.ts";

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
  readonly policy: Readonly<AgentSourcePolicy>;
}
function policy(value: unknown): Readonly<AgentSourcePolicy> {
  const row = properties(value, ["unavailableMessage", "captureWriteFailure"]);
  argument(!Object.hasOwn(row, "unavailableMessage") || nonempty(row.unavailableMessage));
  argument(!Object.hasOwn(row, "captureWriteFailure") || typeof row.captureWriteFailure === "function" && !isProxy(row.captureWriteFailure));
  return Object.freeze(row) as AgentSourcePolicy;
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
export interface CapturedAgent {
  readonly name: string;
  readonly description: string;
  readonly timeoutMs: number;
  readonly sourceInstructions: readonly string[];
  readonly sourceLimits: Readonly<Record<string, SourceLimit>>;
  readonly exposed: readonly CapturedOperationSource[];
}
export function captureOperationRegistry(input: unknown, options?: unknown): {
  services: CapturedServices; operationSources: Readonly<Record<string, CapturedOperationSource>>; agent?: CapturedAgent;
} {
  const definitions = dataBag(input);
  argument(!Object.hasOwn(definitions, CHAT_SOURCE));
  const services: Record<string, CapturedServices[string]> = Object.create(null);
  const operationSources: Record<string, CapturedOperationSource> = Object.create(null);
  const values = options === undefined ? undefined : properties(options, ["name", "description", "expose", "sources", "timeoutMs", "sourceLimits", "sourceInstructions"]);
  const expose = values ? strings(values.expose) : [];
  argument(new Set(expose).size === expose.length);
  const exposed = new Set(expose);
  for (const name of expose) { identifier(name, true); argument(Object.hasOwn(definitions, name)); }
  const policies: Record<string, Readonly<AgentSourcePolicy>> = Object.create(null);
  if (values && Object.hasOwn(values, "sources")) for (const [name, value] of Object.entries(dataBag(values.sources))) {
    argument(exposed.has(name)); policies[name] = policy(value);
  }
  const limits: Record<string, SourceLimit> = Object.create(null);
  if (values && Object.hasOwn(values, "sourceLimits")) for (const [name, value] of Object.entries(dataBag(values.sourceLimits))) {
    const { maxInFlight, overflowMessage } = properties(value, ["maxInFlight", "overflowMessage"]);
    argument(exposed.has(name) && typeof maxInFlight === "number" && Number.isSafeInteger(maxInFlight) && maxInFlight > 0 && nonempty(overflowMessage));
    limits[name] = Object.freeze({ maxInFlight, overflowMessage });
  }
  const defaultPolicy: Readonly<AgentSourcePolicy> = Object.freeze({});
  for (const [name, value] of Object.entries(definitions)) {
    const service = captureService(value, true);
    services[name] = service;
    const field = Object.getOwnPropertyDescriptor(value, "operations");
    if (!field && !exposed.has(name)) continue;
    argument(!field || field.enumerable && "value" in field);
    identifier(name, true);
    const selected = policies[name] ?? defaultPolicy;
    const methods = field ? operations(field.value, name) : Object.freeze([]);
    operationSources[name] = Object.freeze({ name, description: service.description, methods, policy: selected });
  }
  Object.freeze(services); Object.freeze(operationSources);
  if (!values) return { services, operationSources };
  const { name, description } = values;
  argument(nonempty(name) && /^[a-zA-Z0-9_-]{1,64}(?![\s\S])/.test(name) && name !== "load_api" && nonempty(description));
  const timeoutMs = Object.hasOwn(values, "timeoutMs") ? values.timeoutMs : 30_000;
  argument(typeof timeoutMs === "number" && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647);
  const sourceInstructions = Object.hasOwn(values, "sourceInstructions") ? strings(values.sourceInstructions) : Object.freeze([]);
  return { services, operationSources, agent: Object.freeze({ name, description, timeoutMs, sourceInstructions,
    sourceLimits: Object.freeze(limits), exposed: Object.freeze(expose.map(name => operationSources[name])) }) };
}
