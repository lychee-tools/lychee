import { types } from "node:util";
import { isRunnerErrorInstance } from "./errors.ts";
import type { JsonValue } from "@lychee-tools/contract";
import type { LogPayload } from "./types.ts";

const MAX_DEPTH = 6;
const MAX_NODES = 80;
const MAX_ARRAY_ITEMS = 12;
const MAX_STRING_LENGTH = 4096;
const MAX_RAW_STRING_LENGTH = 32_768;
const MAX_TOTAL_STRING_LENGTH = 12_000;
const MAX_PROTO_STEPS = 32;
const TRUNCATED = "[Truncated]";
const CIRCULAR = "[Circular]";
const OMITTED_PROXY = "[Proxy omitted]";
const DIAGNOSTIC_UNAVAILABLE = "[Diagnostic unavailable]";
const NativeError = Error;
const NativeTypeError = TypeError;
const NativeAggregateError = AggregateError;

const nativeStackGetters = captureNativeStackGetters();

type State = {
  nodes: number; stringLength: number; truncated: boolean; active: Set<object>;
  stacks: Array<{ value: object; output: Record<string, JsonValue> }>;
  messages: Array<{ value: string; output: Record<string, JsonValue> }>;
};

/** Safe, bounded, private error diagnostics. Never invokes caller getters, toJSON, or proxy traps. */
export function diagnostic(value: unknown): LogPayload {
  const state: State = { nodes: 0, stringLength: 0, truncated: false, active: new Set(), stacks: [], messages: [] };
  try {
    const output = capture(value, state, 0);
    // Fill root-first messages before stacks; outer wrappers cannot spend the root-cause budget.
    for (const target of state.messages) target.output.message = boundedString(target.value, state, 1024);
    for (const target of state.stacks) {
      const stack = safeStack(target.value, state);
      if (stack !== undefined) target.output.stack = stack;
    }
    if (state.truncated && isJsonObject(output) && !Object.hasOwn(output, "truncated")) output.truncated = true;
    return freeze(output) as LogPayload; // the root capture is always an object
  } catch {
    return Object.freeze({ diagnostic: DIAGNOSTIC_UNAVAILABLE });
  }
}

function freeze(value: JsonValue): JsonValue {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function capture(value: unknown, state: State, depth: number): JsonValue {
  if (!consumeNode(state)) return TRUNCATED;
  if (depth > MAX_DEPTH) return truncate(state);
  if (value === null) return { thrown: null };
  switch (typeof value) {
    case "string": return { thrown: boundedString(value, state) };
    case "boolean": return { thrown: value };
    case "number": return Number.isFinite(value) ? { thrown: Object.is(value, -0) ? 0 : value } : { thrownType: "number", thrown: String(value) };
    case "undefined": return { thrownType: "undefined" };
    case "bigint": return { thrownType: "bigint", thrown: boundedString(value.toString(), state) };
    case "symbol": return { thrownType: "symbol", description: value.description === undefined ? null : boundedString(value.description, state) };
    case "function": return { thrownType: "function" };
    case "object": return captureObject(value, state, depth);
    default: return { thrownType: "unknown" };
  }
}

function captureObject(value: object, state: State, depth: number): JsonValue {
  if (safeIsProxy(value)) return { thrownType: "object", omitted: OMITTED_PROXY };
  if (state.active.has(value)) return CIRCULAR;
  state.active.add(value);
  try {
    const output: Record<string, JsonValue> = {};
    addStringFromChain(output, value, "name", state);
    const message = dataStringFromChain(value, "message");
    addOwnScalarFields(output, value, state);
    addRecordIdentifiers(output, value, state);
    addNested(output, value, "cause", state, depth);
    addNested(output, value, "transactionError", state, depth);
    for (const key of ["readError", "operationError"] as const) {
      const descriptor = ownDescriptor(value, key);
      if (descriptor && "value" in descriptor) addNested(output, value, key, state, depth);
    }
    addAggregateErrors(output, value, state, depth);
    if (message !== undefined) { output.message = ""; state.messages.push({ value: message, output }); }
    state.stacks.push({ value, output });
    if (!Object.keys(output).length) output.thrownType = "object";
    return output;
  } finally {
    state.active.delete(value);
  }
}

function addStringFromChain(output: Record<string, JsonValue>, value: object, key: "name" | "message", state: State): void {
  const raw = dataStringFromChain(value, key);
  if (raw !== undefined) output[key] = boundedString(raw, state);
}

function addOwnScalarFields(output: Record<string, JsonValue>, value: object, state: State): void {
  for (const key of ["code", "errno", "exitCode", "signal", "killed", "stderr", "phase", "operation", "callId", "outcome", "syscall", "path", "jobId", "runId", "conversationId", "inputSequence", "thrown", "thrownType"] as const) {
    const field = key === "inputSequence" && isRunnerErrorInstance(value) ? "turnSequence" : key;
    const raw = ownData(value, field);
    if (typeof raw === "string") output[key] = boundedString(raw, state);
    else if (typeof raw === "number" && Number.isFinite(raw)) output[key] = Object.is(raw, -0) ? 0 : raw;
    else if (typeof raw === "boolean" || raw === null) output[key] = raw;
  }
  const jobStarted = ownData(value, "jobStarted");
  if (typeof jobStarted === "boolean") output.jobStarted = jobStarted;
}

function addRecordIdentifiers(output: Record<string, JsonValue>, value: object, state: State): void {
  const record = ownData(value, "record");
  if (!record || typeof record !== "object" || safeIsProxy(record)) return;
  const selected: Record<string, JsonValue> = {};
  for (const key of ["callId", "operation", "message", "outcome"] as const) {
    const raw = ownData(record, key);
    if (typeof raw === "string") selected[key] = boundedString(raw, state);
  }
  if (Object.keys(selected).length) output.record = selected;
}

function addNested(output: Record<string, JsonValue>, value: object, key: "cause" | "transactionError" | "readError" | "operationError", state: State, depth: number): void {
  const descriptor = ownDescriptor(value, key);
  if (!descriptor || !("value" in descriptor)) return;
  output[key] = capture(descriptor.value, state, depth + 1);
}

function addAggregateErrors(output: Record<string, JsonValue>, value: object, state: State, depth: number): void {
  const errors = ownData(value, "errors");
  if (!errors || typeof errors !== "object" || safeIsProxy(errors) || !Array.isArray(errors)) return;
  const entries = arrayValues(errors, state);
  output.errors = entries.map(entry => capture(entry, state, depth + 1));
  if (errors.length > entries.length) {
    (output.errors as JsonValue[]).push(TRUNCATED);
    state.truncated = true;
  }
}

function arrayValues(value: unknown[], state: State): unknown[] {
  const values: unknown[] = [];
  const limit = Math.min(value.length, MAX_ARRAY_ITEMS);
  for (let index = 0; index < limit; index++) {
    const descriptor = ownDescriptor(value, String(index));
    if (!descriptor || !("value" in descriptor)) {
      values.push(TRUNCATED);
      state.truncated = true;
    } else {
      values.push(descriptor.value);
    }
  }
  return values;
}

function safeStack(value: object, state: State): string | undefined {
  const descriptor = propertyDescriptorFromChain(value, "stack");
  if (!descriptor) return undefined;
  if ("value" in descriptor) return typeof descriptor.value === "string" ? boundedString(descriptor.value, state) : undefined;
  if (!types.isNativeError(value) || !descriptor.get || !nativeStackGetters.has(descriptor.get) || !nativeStackInputsSafe(value)) return undefined;
  const formatter = Object.getOwnPropertyDescriptor(NativeError, "prepareStackTrace");
  // A configurable native stack getter still consults the global formatter. Suppress that hook
  // synchronously, with no user callbacks/awaits, and restore its exact descriptor in finally.
  // This also handles hooks installed BEFORE this module was imported, without trusting them.
  if (formatter && (!("value" in formatter) || !formatter.configurable && !formatter.writable)) return undefined;
  try {
    Object.defineProperty(NativeError, "prepareStackTrace", formatter
      ? { ...formatter, value: undefined } : { value: undefined, configurable: true, writable: true });
    const stack = Reflect.apply(descriptor.get, value, []);
    return typeof stack === "string" ? boundedString(stack, state) : undefined;
  } catch {
    return undefined;
  } finally {
    if (formatter) Object.defineProperty(NativeError, "prepareStackTrace", formatter);
    else Reflect.deleteProperty(NativeError, "prepareStackTrace");
  }
}

function nativeStackInputsSafe(value: object): boolean {
  return dataStringFromChain(value, "name") !== undefined && dataStringFromChain(value, "message") !== undefined;
}

function dataStringFromChain(value: object, key: string): string | undefined {
  const descriptor = propertyDescriptorFromChain(value, key);
  if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "string") return undefined;
  return descriptor.value;
}

function propertyDescriptorFromChain(value: object, key: string): PropertyDescriptor | undefined {
  let current: object | null = value;
  for (let step = 0; current && step < MAX_PROTO_STEPS; step++) {
    if (safeIsProxy(current)) return undefined;
    let descriptor: PropertyDescriptor | undefined;
    try { descriptor = Object.getOwnPropertyDescriptor(current, key); }
    catch { return undefined; }
    if (descriptor) return descriptor;
    try { current = Object.getPrototypeOf(current); }
    catch { return undefined; }
  }
  return undefined;
}

function ownData(value: object, key: string): unknown {
  const descriptor = ownDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function ownDescriptor(value: object, key: string): PropertyDescriptor | undefined {
  if (safeIsProxy(value)) return undefined;
  try { return Object.getOwnPropertyDescriptor(value, key); }
  catch { return undefined; }
}

function consumeNode(state: State): boolean {
  state.nodes++;
  if (state.nodes <= MAX_NODES) return true;
  state.truncated = true;
  return false;
}

function truncate(state: State): string {
  state.truncated = true;
  return TRUNCATED;
}

function boundedString(raw: string, state: State, limit = MAX_STRING_LENGTH): string {
  // Omit overlong source fields rather than scan unbounded text or cut through a credential.
  if (raw.length > MAX_RAW_STRING_LENGTH) return truncate(state);
  let value = redact(raw.toWellFormed());
  if (value.length > limit) {
    value = `${value.slice(0, limit).toWellFormed()}…${TRUNCATED}`;
    state.truncated = true;
  }
  const remaining = MAX_TOTAL_STRING_LENGTH - state.stringLength;
  if (remaining <= TRUNCATED.length) return truncate(state);
  if (value.length > remaining) {
    value = `${value.slice(0, remaining - TRUNCATED.length - 1).toWellFormed()}…${TRUNCATED}`;
    state.truncated = true;
  }
  state.stringLength += value.length;
  return value;
}

function redact(value: string): string {
  return value
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s?#@]+@)/gi, "$1[redacted]@")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(/\b((?:Authorization|Cookie)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gi, "$1[redacted]")
    .replace(/\b(["']?(?:[a-z0-9]{1,32}[_-]){0,8}(?:api[_-]?key|api[_-]?token|access[_-]?token|refresh[_-]?token|secret[_-]?access[_-]?key|private[_-]?key|password|passwd|client[_-]?secret|token|secret)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^"'\s,;&]+)/gi, "$1[redacted]");
}

function captureNativeStackGetters(): ReadonlySet<() => unknown> {
  const getters = new Set<() => unknown>();
  for (const create of [() => new NativeError("stack probe"), () => new NativeTypeError("stack probe"), () => new NativeAggregateError([], "stack probe")]) {
    try {
      const descriptor = propertyDescriptorFromChain(create(), "stack");
      if (descriptor && !("value" in descriptor) && descriptor.get) getters.add(descriptor.get);
    } catch { /* Ignore platform-specific stack shapes. */ }
  }
  return getters;
}

function safeIsProxy(value: object): boolean {
  try { return types.isProxy(value); }
  catch { return true; }
}

function isJsonObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
