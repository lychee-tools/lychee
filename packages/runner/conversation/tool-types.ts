/** Runner-owned invocation state and model-facing tool definitions. */
import type { JsonValue, Operation } from "@lychee-tools/contract";
import type { JSONSchema7 } from "json-schema";
import type { Logger } from "../types.ts";
import type { ConversationToolResult } from "./contracts.ts";

export interface ToolContext {
  readonly abortSignal: AbortSignal;
  readonly logger: Logger;
  readonly clients: Readonly<Record<string, object>>;
}
export type ToolInput = { [key: string]: JsonValue };
export interface DerivedTool {
  readonly name: string;
  readonly description: string;
  readonly resultSchema: JSONSchema7;
  readonly parameters: JSONSchema7;
  readonly kind: Operation["kind"];
  readonly execute: (arguments_: ToolInput, context: ToolContext) =>
    ConversationToolResult | Promise<ConversationToolResult>;
}
