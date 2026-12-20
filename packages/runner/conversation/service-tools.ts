/** Assemble read CodeMode and separately approved native writes from the captured registry. */
import { loadApiName } from "./codemode/load-api.ts";
import { createReadTools, runCodeName } from "./codemode/tool.ts";
import { captureToolResult } from "./tools.ts";
import { argument } from "../value.ts";
import type { ConversationTool } from "./types.ts";
import type { CapturedOperationSource } from "./operations.ts";
import { invokeWriteBinding, registerWriteBinding, type WriteBinding } from "./write-binding.ts";

export const reservedToolNames: ReadonlySet<string> = new Set([runCodeName, loadApiName]);

export function assembleServiceTools(sources: Readonly<Record<string, CapturedOperationSource>>): readonly ConversationTool[] {
  const read: CapturedOperationSource[] = [], writes: ConversationTool[] = [];
  for (const owner of Object.values(sources)) {
    const methods = owner.methods.filter(method => method.kind === "read");
    if (methods.length) read.push(Object.freeze({ ...owner, methods: Object.freeze(methods) }));
    for (const method of owner.methods) {
      if (method.kind !== "write") continue;
      const name = `${owner.name}_${method.name}`;
      argument(!reservedToolNames.has(name));
      const binding: WriteBinding = Object.freeze({ name, owner, method });
      const tool: ConversationTool = Object.freeze({
        name, description: method.description, parameters: method.parameters, kind: method.kind, resultSchema: method.resultSchema,
        async execute(args, context) {
          argument(arguments.length === 2);
          return invokeWriteBinding(binding, context, args, method.validateArguments,
            result => captureToolResult({ status: "completed", result }, method));
        },
      } satisfies ConversationTool);
      registerWriteBinding(tool.execute, binding);
      writes.push(tool);
    }
  }
  if (!read.length) return writes;
  const [code, loader] = createReadTools(Object.freeze(read));
  return [code, ...writes, loader];
}
