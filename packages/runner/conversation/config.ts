/** Capture conversation configuration before IO; compile the declared tool contracts locally. */
import { isProxy } from "node:util/types";
import { conversationJson } from "./json.ts";
import { captureTools, type CapturedTool } from "./tools.ts";
import type { ChatAuditEntry, ChatFunctionTool } from "@lychee-tools/contract";
import type { CapturedAuditServices, CapturedServices } from "../service-definitions.ts";
import { captureOperationRegistry, type CapturedOperationSource } from "./operations.ts";
import { assembleServiceTools } from "./service-tools.ts";
import type { ChatDefinition, ConversationRunnerOptions } from "./types.ts";
import { argument, directoryArgument, nonempty, properties } from "../value.ts";

export type ConversationConfig = Pick<ConversationRunnerOptions, "recordDirectory" | "instructions"> & {
  tools: readonly CapturedTool[]; declarations: readonly ChatFunctionTool[];
  chat: Pick<ChatDefinition<ChatAuditEntry>, "description" | "audits" | "clientFactory">;
  auxiliaryServices: CapturedServices;
  auditServices: CapturedAuditServices;
  operationSources: Readonly<Record<string, CapturedOperationSource>>;
};
export function captureConversationConfig(input: unknown): ConversationConfig {
  argument(!isProxy(input));
  const values = properties(input, ["recordDirectory", "instructions", "services"]);
  directoryArgument(values.recordDirectory); argument(nonempty(values.instructions));
  conversationJson(values.instructions, 1_000_000);
  const { chat, auxiliaryServices, operationSources } = captureOperationRegistry(values.services);
  argument(chat !== undefined);
  // Preserve the primary model's precedence in summary computation.
  const auditServices = Object.freeze({ chat, ...auxiliaryServices });
  const { tools, declarations } = captureTools(assembleServiceTools(operationSources));
  return Object.freeze({ recordDirectory: values.recordDirectory, instructions: values.instructions, tools, declarations,
    // Capture erases registry types; execution checks the returned client's model method.
    chat: chat as unknown as ConversationConfig["chat"], auxiliaryServices, operationSources, auditServices });
}
