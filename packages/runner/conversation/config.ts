/** Capture conversation configuration before IO; compile the declared tool contracts locally. */
import { isProxy } from "node:util/types";
import { conversationJson } from "./json.ts";
import { captureTools, maxToolCount, type CapturedTool } from "./tools.ts";
import type { ChatAuditEntry, ChatFunctionTool, ChatModel, Service } from "@lychee-tools/contract";
const CHAT_SOURCE = "chat";
import { captureService, type CapturedAuditServices, type CapturedServices } from "../service-definitions.ts";
import { captureOperationRegistry, type CapturedOperationSource } from "./operations.ts";
import { assembleServiceTools, reservedToolNames } from "./service-tools.ts";
import { captureToolAudit, dataArray } from "./tool-audit.ts";
import type { ConversationRunnerOptions } from "./types.ts";
import { argument, directoryArgument, nonempty, properties } from "../value.ts";

export type ConversationConfig = Pick<ConversationRunnerOptions, "recordDirectory" | "instructions" | "clock"> & {
  tools: readonly CapturedTool[]; declarations: readonly ChatFunctionTool[];
  chatService: Pick<Service<ChatModel, ChatAuditEntry>, "createClient">;
  services: CapturedServices;
  auditServices: CapturedAuditServices;
  operationSources: Readonly<Record<string, CapturedOperationSource>>;
  recheckAfterAck: Readonly<Record<string, readonly string[]>>;
};
export function captureConversationConfig(input: unknown): ConversationConfig {
  argument(!isProxy(input));
  const values = properties(input, ["recordDirectory", "instructions", "clock", "tools", "chatService", "services", "toolAudit"]);
  directoryArgument(values.recordDirectory); argument(nonempty(values.instructions));
  conversationJson(values.instructions, 1_000_000);
  const { services, operationSources } = captureOperationRegistry(values.services);
  const chat = captureService(values.chatService, true);
  // Capture erases registry types; execution checks the returned client's model method.
  const chatService = chat as unknown as ConversationConfig["chatService"];
  const auditServices = Object.freeze({ [CHAT_SOURCE]: chat, ...services });
  const recheckAfterAck = captureToolAudit(values.toolAudit);
  let clock: ConversationRunnerOptions["clock"];
  if (Object.hasOwn(values, "clock")) {
    const fields = properties(values.clock, ["capture"]);
    argument(typeof fields.capture === "function" && !isProxy(fields.capture));
    clock = Object.freeze({ capture: fields.capture as NonNullable<ConversationRunnerOptions["clock"]>["capture"] });
  }
  const hostTools = dataArray(values.tools, maxToolCount);
  const { tools, declarations } = captureTools([...hostTools, ...assembleServiceTools(operationSources)]);
  argument(tools.slice(0, hostTools.length).every(tool => !reservedToolNames.has(tool.name)));
  return Object.freeze({ recordDirectory: values.recordDirectory, instructions: values.instructions, tools, declarations,
    chatService, services, operationSources, auditServices, recheckAfterAck, ...(clock === undefined ? {} : { clock }) });
}
