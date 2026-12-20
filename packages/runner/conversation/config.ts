/** Capture conversation configuration before IO; compile the declared tool contracts locally. */
import { isProxy } from "node:util/types";
import { conversationJson } from "./json.ts";
import { captureTools, type CapturedTool } from "./tools.ts";
import type { ChatAuditEntry, ChatFunctionTool, ChatModel, Service } from "@lychee-tools/contract";
import type { CapturedAuditServices, CapturedServices } from "../service-definitions.ts";
import { captureOperationRegistry, type CapturedOperationSource } from "./operations.ts";
import { assembleServiceTools } from "./service-tools.ts";
import type { ConversationRunnerOptions } from "./types.ts";
import { argument, directoryArgument, nonempty, properties } from "../value.ts";

export type ConversationConfig = Pick<ConversationRunnerOptions, "recordDirectory" | "instructions" | "clock"> & {
  tools: readonly CapturedTool[]; declarations: readonly ChatFunctionTool[];
  chat: Pick<Service<ChatModel, ChatAuditEntry>, "createClient">;
  auxiliaryServices: CapturedServices;
  auditServices: CapturedAuditServices;
  operationSources: Readonly<Record<string, CapturedOperationSource>>;
};
export function captureConversationConfig(input: unknown): ConversationConfig {
  argument(!isProxy(input));
  const values = properties(input, ["recordDirectory", "instructions", "clock", "services"]);
  directoryArgument(values.recordDirectory); argument(nonempty(values.instructions));
  conversationJson(values.instructions, 1_000_000);
  const { chat, auxiliaryServices, operationSources } = captureOperationRegistry(values.services);
  argument(chat !== undefined);
  // Preserve the primary model's precedence in summary computation.
  const auditServices = Object.freeze({ chat, ...auxiliaryServices });
  let clock: ConversationRunnerOptions["clock"];
  if (Object.hasOwn(values, "clock")) {
    const fields = properties(values.clock, ["capture"]);
    argument(typeof fields.capture === "function" && !isProxy(fields.capture));
    clock = Object.freeze({ capture: fields.capture as NonNullable<ConversationRunnerOptions["clock"]>["capture"] });
  }
  const { tools, declarations } = captureTools(assembleServiceTools(operationSources));
  return Object.freeze({ recordDirectory: values.recordDirectory, instructions: values.instructions, tools, declarations,
    // Capture erases registry types; execution checks the returned client's model method.
    chat: chat as unknown as ConversationConfig["chat"], auxiliaryServices, operationSources, auditServices,
    ...(clock === undefined ? {} : { clock }) });
}
