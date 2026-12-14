/** Private in-process capabilities. Wire names and historical decisions are not authority. */
import { isPromise, isProxy } from "node:util/types";
import type { JsonValue } from "@lychee-tools/contract";
import { argument, properties } from "../value.ts";
import { RunnerError } from "../errors.ts";
import { conversationJson, freezeJson } from "./json.ts";
import { fingerprint } from "../json.ts";
import type { CaptureWriteFailure, ConversationTool, ConversationToolContext, ToolArguments } from "./types.ts";
import type { ConversationToolResult } from "./contracts.ts";
import type { CapturedOperation, CapturedOperationSource } from "./operations.ts";
import type { ServiceDefinitions } from "../types.ts";

export type AgentBinding = Readonly<{ name: string; owner: CapturedOperationSource; method: CapturedOperation }>;
export type WriteTarget = Readonly<{ owner: CapturedOperationSource; receiver: object; method: (...args: unknown[]) => unknown; authority: object }>;
const sameJson = (a: unknown, b: unknown) => fingerprint(a as JsonValue) === fingerprint(b as JsonValue);
const bindings = new WeakMap<ConversationTool["execute"], AgentBinding>();
const invocations = new WeakMap<object, AgentInvocation>();

export function registerAgentBinding(execute: ConversationTool["execute"], binding: AgentBinding): void {
  argument(!bindings.has(execute)); bindings.set(execute, Object.freeze(binding));
}
export function agentBindingFor<S extends ServiceDefinitions>(tool: ConversationTool<S>): AgentBinding | undefined {
  const binding = bindings.get(tool.execute as ConversationTool["execute"]);
  if (!binding) return undefined;
  argument(tool.name === binding.name && tool.kind === "write"
    && sameJson(tool.parameters, binding.method.parameters) && sameJson(tool.resultSchema, binding.method.resultSchema));
  return binding;
}
function input(value: unknown, validate: (value: unknown) => boolean): ToolArguments {
  const captured = conversationJson(value, 100_000_000);
  argument(captured !== null && typeof captured === "object" && !Array.isArray(captured) && validate(captured));
  freezeJson(captured); return captured;
}
export function methodValue(receiver: object, name: string): (...args: unknown[]) => unknown {
  argument(receiver !== null && typeof receiver === "object" && !isProxy(receiver));
  const descriptor = Object.getOwnPropertyDescriptor(receiver, name);
  argument(descriptor && descriptor.enumerable && "value" in descriptor && typeof descriptor.value === "function" && !isProxy(descriptor.value));
  return descriptor.value;
}
function failure(from: CaptureWriteFailure, cause: unknown) {
  const value = from(cause);
  if (value === undefined) return;
  const { result, retainIfRecordingFailed } = properties(value, ["result", "retainIfRecordingFailed"]);
  const captured = conversationJson(result, 100_000_000);
  argument(typeof retainIfRecordingFailed === "boolean" && captured !== null && typeof captured === "object" && !Array.isArray(captured));
  freezeJson(captured);
  return { result: { status: "failed", result: captured } satisfies ConversationToolResult, retainIfRecordingFailed };
}

/** One current call, one resolved receiver/function, one exact argument fingerprint and one attempt. */
export class AgentInvocation {
  private accepting = true;
  private context?: ConversationToolContext;
  private attempted = false;
  private readonly binding: AgentBinding | undefined;
  private readonly original: ToolArguments;
  private readonly admit: () => void;
  private readonly checkOwner: () => Promise<void>;
  private readonly targets = new Map<string, ReadonlyMap<string, WriteTarget>>();
  private readonly report: (cause: unknown) => Promise<void>;
  private projected?: ReturnType<typeof failure>;
  constructor(binding: AgentBinding | undefined, original: ToolArguments, admit: () => void,
    checkOwner: () => Promise<void>, report: (cause: unknown) => Promise<void>) {
    this.binding = binding; this.original = original; this.admit = admit; this.checkOwner = checkOwner; this.report = report;
  }
  attach(context: ConversationToolContext): void {
    argument(!this.context && !invocations.has(context)); this.context = context; invocations.set(context, this);
  }
  addTargets(source: string, targets: ReadonlyMap<string, WriteTarget>): void { this.targets.set(source, targets); }
  close(): void { this.accepting = false; }
  get projectedFailure() { return this.projected; }
  private check(): void {
    if (!this.accepting) throw new RunnerError("CONTEXT_CLOSED", "conversation.agent_method");
    this.admit();
  }
  async invoke(binding: AgentBinding, context: ConversationToolContext, value: unknown, validate: (value: unknown) => boolean,
    capture: (value: unknown) => ConversationToolResult): Promise<ConversationToolResult> {
    this.check();
    argument(!this.attempted); this.attempted = true;
    argument(binding === this.binding && context === this.context);
    // validate comes from the immutable snapshot of the *authority*, not from a tool alias.
    const captured = input(value, validate);
    argument(sameJson(captured, this.original));
    const { owner, method } = binding;
    const target = this.targets.get(owner.name)?.get(method.name);
    argument(target && target.owner === owner && target.authority === method.authority);
    await this.checkOwner(); this.check();
    argument(methodValue(target.receiver, binding.method.name) === target.method);
    let resolved: unknown;
    try {
      const returned = Reflect.apply(target.method, target.receiver, [captured]);
      resolved = isPromise(returned) ? await returned : returned;
    } catch (cause) {
      // Project synchronously and only at the exact managed write boundary. A bad projector
      // cannot hide the real cause or mint a result with an unvalidated shape.
      try { if (owner.policy.captureWriteFailure) this.projected = failure(owner.policy.captureWriteFailure, cause); } catch { /* Use generic failure. */ }
      await this.report(cause); throw cause;
    }
    return capture(resolved);
  }
}
export async function invokeAgentBinding(binding: AgentBinding, context: ConversationToolContext, value: unknown,
  validate: (value: unknown) => boolean, capture: (value: unknown) => ConversationToolResult): Promise<ConversationToolResult> {
  const invocation = invocations.get(context);
  argument(invocation);
  return invocation.invoke(binding, context, value, validate, capture);
}
