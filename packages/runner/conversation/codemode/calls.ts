/** Invocation-local host bridge: object schema checks, private facts, capability lifetime and callback draining. */
import { createHash, randomUUID } from "node:crypto";
import { isPromise } from "node:util/types";
import type { CodemodeTool } from "@earendil-works/pi-codemode";
import { stringifyJson } from "../../json.ts";
import { diagnostic } from "../../diagnostic.ts";
import type { JsonValue } from "@lychee-tools/contract";
import type { LogLevel, LogPayload } from "../../types.ts";
import { argument } from "../../value.ts";
import { conversationJson } from "../json.ts";
import { guestFailureMessage } from "../failure.ts";
import type { ConversationToolContext, SourceLimit } from "../types.ts";
import type { CapturedOperation, CapturedOperationSource } from "../operations.ts";
import { methodValue } from "../agent-binding.ts";
import { invokeScopedClientMethod } from "../client-method.ts";

export class CodeInvocation {
  readonly controller = new AbortController();
  readonly signal: AbortSignal;
  private accepting = true;
  private readonly pending = new Set<Promise<unknown>>();
  private recordingFailed = false;
  private readonly active = new Map<string, number>();
  private readonly context: ConversationToolContext;
  private readonly limits: Readonly<Record<string, SourceLimit>>;
  constructor(context: ConversationToolContext, limits: Readonly<Record<string, SourceLimit>>) {
    this.context = context; this.limits = limits;
    this.signal = AbortSignal.any([context.abortSignal, this.controller.signal]);
  }
  async log(level: LogLevel, message: string, data?: LogPayload): Promise<void> {
    try { await this.context.logger[level](message, data); }
    catch {
      this.recordingFailed = true; this.controller.abort();
      throw new Error("Code tool recording failed; further actions are closed.");
    }
  }
  private admit(signal: AbortSignal): void {
    if (!this.accepting || this.recordingFailed || signal.aborted) throw new Error("Code tool execution is closed or cancelled.");
  }
  private withSlot<T>(source: string, invoke: () => T): T {
    const limit = Object.hasOwn(this.limits, source) ? this.limits[source] : undefined;
    if (!limit) return invoke();
    const used = this.active.get(source) ?? 0;
    if (used >= limit.maxInFlight) throw new Error(limit.overflowMessage);
    this.active.set(source, used + 1);
    const release = () => this.active.set(source, this.active.get(source)! - 1);
    try {
      const result = invoke();
      if (isPromise(result)) { void result.then(release, release); return result; }
      release(); return result;
    } catch (cause) { release(); throw cause; }
  }
  global(module: CapturedOperationSource, method: CapturedOperation): CodemodeTool {
    return { name: `${module.name}.${method.name}`, description: method.description, inputSchema: { ...method.parameters }, outputSchema: { ...method.resultSchema },
      execute: (args, { signal }) => {
        const combined = AbortSignal.any([this.signal, signal]);
        const promise = this.call(module, method, args, combined);
        this.pending.add(promise);
        void promise.then(() => this.pending.delete(promise), () => this.pending.delete(promise));
        return promise;
      } };
  }
  private async call(module: CapturedOperationSource, method: CapturedOperation, input: unknown, signal: AbortSignal): Promise<JsonValue> {
    this.admit(signal);
    const invocationId = randomUUID(), name = `${module.name}.${method.name}`, identity = { invocationId, name };
    let result: JsonValue | undefined, caught: JsonValue | undefined;
    let hostFailure = false;
    let message = `Code method ${name}: invalid arguments; pass one object matching the declared parameters schema ({} for an empty input).`;
    try {
      const args = conversationJson(input, 100_000_000);
      const encodedArguments = stringifyJson(args);
      await this.log("info", "Code nested call started.", { ...identity,
        argumentBytes: Buffer.byteLength(encodedArguments), argumentSha256: createHash("sha256").update(encodedArguments).digest("hex") });
      if (args === null || typeof args !== "object" || Array.isArray(args) || !method.validateArguments(args)) throw new Error(message);
      hostFailure = true;
      this.admit(signal);
      const client = this.context.clients[module.name];
      if (!client && module.policy.unavailableMessage) throw new Error(module.policy.unavailableMessage);
      argument(client);
      const fn = methodValue(client, method.name);
      const guard = () => this.admit(signal);
      guard();
      const returned = this.withSlot(module.name, () => invokeScopedClientMethod(fn, [args], guard, value => {
        try {
          const captured = conversationJson(value, 100_000_000);
          argument(method.validateResult(captured));
          return captured;
        } catch (cause) {
          hostFailure = false;
          message = `Code method ${name}: invalid result; returned value does not match the declared result schema or safe JSON contract.`;
          throw cause;
        }
      }));
      result = isPromise(returned) ? await returned : returned;
    } catch (cause) {
      if (hostFailure) message = `Code method ${name}: ${guestFailureMessage(cause)}`;
      caught = diagnostic(cause);
    }
    const summary = result === undefined ? undefined : stringifyJson(result);
    await this.log("info", "Code nested call finished.", { ...identity, status: caught === undefined ? "completed" : "failed",
      ...(summary === undefined ? {} : { resultBytes: Buffer.byteLength(summary), resultSha256: createHash("sha256").update(summary).digest("hex") }),
      ...(caught === undefined ? {} : { diagnostic: caught }) });
    if (this.recordingFailed) throw new Error("Code tool recording failed; further actions are closed.");
    if (caught !== undefined || result === undefined) throw new Error(message);
    return result;
  }
  async finish(): Promise<void> {
    this.accepting = false;
    await Promise.allSettled([...this.pending]);
    if (this.recordingFailed) throw new Error("Code tool recording failed; further actions are closed.");
  }
}
