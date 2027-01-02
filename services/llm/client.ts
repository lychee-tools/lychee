import { randomUUID } from "node:crypto";
import { isProxy } from "node:util/types";
import { PiClient } from "./pi/client.ts";
import type { CredentialStore } from "./service-options.ts";
import type { ModelSettings } from "./pi/settings.ts";
import { clientLifetime } from "./lifecycle.ts";
import { captureAbortSignal, onAuditFailure } from "./request-abort.ts";
import { responseJsonLimits } from "./limits.ts";
import { captureBoundedJson } from "./bounded-json.ts";
import { validTokenUsage, validWebSearchUsage } from "./usage.ts";
import { LlmCallError, LlmAuditError, errorDetails, publicError } from "./errors.ts";
import { captureRequest, captureSearchRequest, compileOutputSchema } from "./schema.ts";
import type { ValidatedGenerateResponse as LlmGenerateResponse, ValidatedSearchResponse as LlmSearchResponse } from "./contracts.ts";
import type { LlmClientOptions, LlmGenerateResponseRecord, LlmSearchResponseRecord, LlmGenerateRequest, LlmSearchRequest,
  LlmMetadata, LlmRequestRecord, LlmResponseRecord, LlmAuditEntry } from "./types.ts";
import type { AuditCallback, JsonValue } from "@lychee-tools/contract";
import type { PiReply, PreparedRequest } from "./pi/types.ts";
// Keep native validation identical without allocating an audit identity for unrecorded calls.
const unrecordedCallId = "00000000-0000-4000-8000-000000000000";
// Keep the public result's original JavaScript object semantics, including nested objects.
const publicObjects = { plainObjects: true };
type Outcome = Pick<LlmGenerateResponseRecord, "operation" | "response"> | Pick<LlmSearchResponseRecord, "operation" | "response">;

function metadata(operation: string, reply: Omit<LlmMetadata, "elapsedMs">) {
  const usageDiagnostics: NonNullable<LlmResponseRecord["diagnostics"]> = {};
  const result: Omit<LlmMetadata, "elapsedMs"> = {};
  let error: Error | undefined;
  for (const key of ["responseId", "provider", "model"] as const) {
    if (reply[key] !== undefined) {
      if (typeof reply[key] !== "string" || !reply[key]!.isWellFormed()) error ??= new Error("Invalid response metadata.");
      else result[key] = reply[key];
    }
  }
  if (reply.tokenUsage !== undefined) {
    if (validTokenUsage(reply.tokenUsage)) result.tokenUsage = { ...reply.tokenUsage };
    else usageDiagnostics.tokenUsageObservationError = errorDetails(new LlmCallError("TRANSPORT", "Invalid token usage."));
  }
  const search = reply.webSearchUsage;
  if (search !== undefined) {
    if (validWebSearchUsage(operation, search)) result.webSearchUsage = { searchCalls: search.searchCalls, complete: search.complete };
    else usageDiagnostics.webSearchUsageObservationError = errorDetails(new LlmCallError("TRANSPORT", "Invalid web search usage."));
  }
  return { value: result, error, usageDiagnostics };
}

/** Whole-call deadline, even when transport ignores abort. The SDK's SSE timeout only covers headers. */
async function send(prepared: PreparedRequest, timeoutMs: number, observe: <T>(invoke: () => Promise<T>) => Promise<T>, auditSignal?: AbortSignal): Promise<PiReply> {
  const controller = new AbortController();
  const unlisten = onAuditFailure(auditSignal, controller);
  let deadline: LlmCallError | undefined;
  let resolveTimeout!: (reply: PiReply) => void, rejectTimeout!: (reason: unknown) => void;
  const expired = new Promise<PiReply>((resolve, reject) => { resolveTimeout = resolve; rejectTimeout = reject; });
  const timer = setTimeout(() => {
    const error = deadline = new LlmCallError("TIMEOUT", publicError("TIMEOUT").message);
    controller.abort(error);
    queueMicrotask(() => {
      const partial = prepared.timeoutReply?.();
      if (partial) resolveTimeout(partial); else rejectTimeout(error);
    });
  }, timeoutMs);
  try {
    const pending = observe(() => Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return prepared.send({ signal: controller.signal, timeoutMs });
    }));
    const result = await Promise.race([pending, expired]);
    if (deadline && !(result.status === "failed" && result.error.code === "TIMEOUT")) {
      // Even if an earlier audit fault already aborted transport, the deadline still bounds waiting.
      throw deadline;
    }
    return result;
  } finally { unlisten(); clearTimeout(timer); }
}

/** Structured operations on the host-selected model, with optional audit. */
export function createLlmClient(credentials: CredentialStore, settings: ModelSettings, timeoutMs: number, options: LlmClientOptions = {}) {
  if (arguments.length > 4) throw new TypeError("createLlmClient accepts credentials, model settings, timeout and optional audit settings.");
  function properties(value: unknown, allowed: string[]): Record<string, unknown> {
    if (!value || typeof value !== "object" || isProxy(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new TypeError("Invalid LLM audit configuration.");
    const captured: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (typeof key !== "string" || !allowed.includes(key) || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) throw new TypeError("Invalid LLM audit configuration.");
      captured[key] = descriptor.value;
    }
    return captured;
  }
  const configured = properties(options, ["audit"]);
  if (configured.audit !== undefined && (typeof configured.audit !== "function" || isProxy(configured.audit))) throw new TypeError("Audit must be a function.");
  const audit = configured.audit as AuditCallback<LlmAuditEntry> | undefined;
  const auditSignal = captureAbortSignal(audit?.signal);
  if (audit && !auditSignal) throw new TypeError("Audit requires an AbortSignal.");
  const { track, observe, dispose } = clientLifetime();
  const pi = new PiClient(credentials, settings, observe);
  async function run(operation: "generate", input: LlmGenerateRequest, argumentCount: number): Promise<LlmGenerateResponse>;
  async function run(operation: "search", input: LlmSearchRequest, argumentCount: number): Promise<LlmSearchResponse>;
  async function run(operation: "generate" | "search", input: LlmGenerateRequest | LlmSearchRequest, argumentCount: number): Promise<LlmGenerateResponse | LlmSearchResponse> {
    const started = performance.now(), callId = audit ? randomUUID() : unrecordedCallId;
    const elapsed = () => Math.round(performance.now() - started);
    let observed: Omit<LlmMetadata, "elapsedMs"> = {};
    let diagnostics: LlmResponseRecord["diagnostics"];
    let candidate: JsonValue | undefined;
    let outcome: Outcome;
    let prepared: PreparedRequest;
    let record: LlmRequestRecord;
    let validate: (value: unknown) => boolean;
    const failure = (error: unknown) => ({ status: "failed" as const, error: publicError(error instanceof LlmCallError ? error.code : "TRANSPORT") });
    const finish = async (outcome: Outcome) => {
      const auditRecord: LlmResponseRecord = { callId, ...outcome, metadata: { ...observed, elapsedMs: elapsed() },
        ...(candidate === undefined ? {} : { candidate }), ...(diagnostics ? { diagnostics } : {}) };
      try { await audit?.({ event: "llm.response", payload: structuredClone(auditRecord) }); }
      catch (cause) { throw new LlmAuditError("afterResponse", cause, auditRecord); }
      return outcome.response;
    };
    try {
      if (argumentCount !== 1) throw new LlmCallError("INVALID_REQUEST", "Each method accepts only a request.");
      const call = operation === "generate"
        ? { operation, request: captureRequest(input as LlmGenerateRequest) }
        : { operation, request: captureSearchRequest(input as LlmSearchRequest) };
      validate = compileOutputSchema(call.request.outputSchema);
      prepared = pi.prepare(structuredClone(call));
      // The input is already captured and preparation yields JSON parameters.
      // The receiving audit sink owns its record limits.
      record = { callId, ...call, timeoutMs, parameters: prepared.record.parameters,
        ...(prepared.record.provider === undefined ? {} : { provider: prepared.record.provider }),
        ...(prepared.record.model === undefined ? {} : { model: prepared.record.model }) };
    } catch (error) {
      diagnostics = { error: errorDetails(error) };
      if (operation === "search") observed = { webSearchUsage: { searchCalls: 0, complete: true } };
      return finish({ operation, response: failure(error) });
    }
    try { await audit?.({ event: "llm.request", payload: structuredClone(record) }); }
    catch (cause) { throw new LlmAuditError("beforeRequest", cause, record); }
    try {
      const reply = await send(prepared, timeoutMs, observe, auditSignal);
      const observedResult = metadata(operation, reply);
      observed = observedResult.value;
      const { usageDiagnostics } = observedResult;
      if (Object.keys(usageDiagnostics).length) diagnostics = usageDiagnostics;
      if (reply.diagnostics) {
        const captured = captureBoundedJson(reply.diagnostics, "TRANSPORT", responseJsonLimits.diagnostics) as NonNullable<LlmResponseRecord["diagnostics"]>;
        diagnostics = diagnostics ? captureBoundedJson({ ...captured, ...diagnostics }, "TRANSPORT", responseJsonLimits.diagnostics) as typeof captured : captured;
      }
      if (observedResult.error) throw observedResult.error;
      if (reply.status === "completed") {
        let output: JsonValue;
        try {
          candidate = captureBoundedJson(reply.output, "INVALID_OUTPUT", responseJsonLimits.output, publicObjects);
          output = candidate;
          if (!validate(output)) throw new Error("Schema mismatch.");
        } catch {
          return finish({ operation, response: { status: "failed", error: publicError("INVALID_OUTPUT") } });
        }
        if (operation === "search") {
          const sources = captureBoundedJson(reply.sources, "TRANSPORT", responseJsonLimits.sources, publicObjects);
          if (!Array.isArray(sources) || sources.some(source => !source || typeof source !== "object" || Array.isArray(source)
            || Object.keys(source).some(key => !["title", "url"].includes(key)) || typeof source.title !== "string" || typeof source.url !== "string"
            || !URL.canParse(source.url) || !["http:", "https:"].includes(new URL(source.url).protocol))) throw new Error("Invalid search sources.");
          outcome = { operation, response: { status: "completed", output, sources: sources as { title: string; url: string }[] } };
        } else outcome = { operation, response: { status: "completed", output } };
      } else if (["refused", "incomplete", "failed"].includes(reply.status)) {
        const error = publicError(reply.status === "refused" ? "REFUSED" : reply.status === "incomplete" ? "INCOMPLETE" : reply.error.code);
        outcome = { operation, response: { status: reply.status, error } };
      } else throw new Error("Unknown Pi response status.");
    } catch (error) {
      diagnostics = { ...(diagnostics ?? {}), error: errorDetails(error) };
      outcome = { operation, response: failure(error) };
    }
    return finish(outcome);
  }
  return {
    generate(input: LlmGenerateRequest) { return track(() => run("generate", input, arguments.length)); },
    search(input: LlmSearchRequest) { return track(() => run("search", input, arguments.length)); },
    [Symbol.asyncDispose]: dispose,
  };
}
