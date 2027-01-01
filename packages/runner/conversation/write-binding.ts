/** Private in-process capabilities. Wire names and historical decisions are not authority. */
import { isProxy } from "node:util/types";
import type { JsonValue } from "@lychee-tools/contract";
import { argument } from "../value.ts";
import { RunnerError } from "../errors.ts";
import { conversationJson, freezeJson } from "./json.ts";
import { isInvalidOperationResult } from "./operation-result.ts";
import { fingerprint } from "../json.ts";
import type { DerivedTool, ToolContext, ToolInput } from "./tool-types.ts";
import type { ConversationToolResult } from "./contracts.ts";
import type { CapturedOperation, CapturedOperationSource } from "./operations.ts";

export type WriteBinding = Readonly<{ name: string; owner: CapturedOperationSource; method: CapturedOperation }>;
export type WriteTarget = Readonly<{ owner: CapturedOperationSource; receiver: object; method: unknown; invoke: (...args: unknown[]) => Promise<unknown>; authority: object }>;
const sameJson = (a: unknown, b: unknown) => fingerprint(a as JsonValue) === fingerprint(b as JsonValue);
const bindings = new WeakMap<DerivedTool["execute"], WriteBinding>();
const invocations = new WeakMap<object, WriteInvocation>();

export function registerWriteBinding(execute: DerivedTool["execute"], binding: WriteBinding): void {
  argument(!bindings.has(execute)); bindings.set(execute, Object.freeze(binding));
}
export function writeBindingFor(tool: DerivedTool): WriteBinding | undefined {
  const binding = bindings.get(tool.execute);
  if (!binding) return undefined;
  argument(tool.name === binding.name && tool.kind === "write"
    && sameJson(tool.parameters, binding.method.parameters) && sameJson(tool.resultSchema, binding.method.resultSchema));
  return binding;
}
function input(value: unknown, validate: (value: unknown) => boolean): ToolInput {
  const captured = conversationJson(value, 100_000_000);
  argument(captured !== null && typeof captured === "object" && !Array.isArray(captured) && validate(captured));
  freezeJson(captured); return captured;
}
export function methodValue(receiver: object, name: string): (...args: unknown[]) => Promise<unknown> {
  argument(receiver !== null && typeof receiver === "object" && !isProxy(receiver));
  const descriptor = Object.getOwnPropertyDescriptor(receiver, name);
  argument(descriptor && descriptor.enumerable && "value" in descriptor && typeof descriptor.value === "function" && !isProxy(descriptor.value));
  return descriptor.value;
}
/** One current call, one resolved receiver/function, one exact argument fingerprint and one attempt. */
export class WriteInvocation {
  private accepting = true;
  private context?: ToolContext;
  private attempted = false;
  private readonly binding: WriteBinding | undefined;
  private readonly original: ToolInput;
  private readonly admit: () => void;
  private readonly checkOwner: () => Promise<void>;
  private readonly targets = new Map<string, ReadonlyMap<string, WriteTarget>>();
  private readonly report: (cause: unknown) => Promise<void>;
  constructor(binding: WriteBinding | undefined, original: ToolInput, admit: () => void,
    checkOwner: () => Promise<void>, report: (cause: unknown) => Promise<void>) {
    this.binding = binding; this.original = original; this.admit = admit; this.checkOwner = checkOwner; this.report = report;
  }
  attach(context: ToolContext): void {
    argument(!this.context && !invocations.has(context)); this.context = context; invocations.set(context, this);
  }
  addTargets(source: string, targets: ReadonlyMap<string, WriteTarget>): void { this.targets.set(source, targets); }
  close(): void { this.accepting = false; }
  private check(): void {
    if (!this.accepting) throw new RunnerError("CONTEXT_CLOSED", "conversation.write_method");
    this.admit();
  }
  async invoke(binding: WriteBinding, context: ToolContext, value: unknown, validate: (value: unknown) => boolean,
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
    argument(methodValue(target.receiver, method.name) === target.method);
    let resolved: unknown;
    try {
      resolved = await target.invoke(captured);
    } catch (cause) {
      if (isInvalidOperationResult(cause)) throw cause.cause;
      await this.report(cause); throw cause;
    }
    return capture(resolved);
  }
}
export async function invokeWriteBinding(binding: WriteBinding, context: ToolContext, value: unknown,
  validate: (value: unknown) => boolean, capture: (value: unknown) => ConversationToolResult): Promise<ConversationToolResult> {
  const invocation = invocations.get(context);
  argument(invocation);
  return invocation.invoke(binding, context, value, validate, capture);
}
