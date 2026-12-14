/** Assemble read CodeMode and separately approved native writes from the captured registry. */
import { loadApiName } from "./codemode/load-api.ts";
import { createReadTools } from "./codemode/tool.ts";
import { captureToolResult } from "./tools.ts";
import { argument } from "../value.ts";
import type { ConversationTool } from "./types.ts";
import type { CapturedAgent, CapturedOperationSource } from "./operations.ts";
import { invokeAgentBinding, registerAgentBinding, type AgentBinding } from "./agent-binding.ts";

export function assembleAgentTools(agent: CapturedAgent): readonly ConversationTool[] {
  const read: CapturedOperationSource[] = [], writes: ConversationTool[] = [];
  for (const owner of agent.exposed) {
    const methods = owner.methods.filter(method => method.kind === "read");
    if (methods.length) read.push(Object.freeze({ ...owner, methods: Object.freeze(methods) }));
    for (const method of owner.methods) {
      if (method.kind !== "write") continue;
      const name = `${owner.name}_${method.name}`;
      argument(name !== loadApiName);
      const binding: AgentBinding = Object.freeze({ name, owner, method });
      const tool: ConversationTool = Object.freeze({
        name, description: method.description, parameters: method.parameters, kind: method.kind, resultSchema: method.resultSchema,
        async execute(args, context) {
          argument(arguments.length === 2);
          return invokeAgentBinding(binding, context, args, method.validateArguments,
            result => captureToolResult({ status: "completed", result }, method));
        },
      } satisfies ConversationTool);
      registerAgentBinding(tool.execute, binding);
      writes.push(tool);
    }
  }
  if (!read.length) return writes;
  const [code, loader] = createReadTools(agent, Object.freeze(read));
  return [code, ...writes, loader];
}
