/** Stateless documentation over captured host-authorized read declarations; never binds or registers services. */
import type { JSONSchema7 } from "json-schema";
import { conversationJson } from "../json.ts";
import { captureTools, captureToolResult } from "../tools.ts";
import type { ConversationTool } from "../types.ts";
import type { CapturedOperationSource } from "../operations.ts";

const loaders = new WeakSet<ConversationTool["execute"]>();
export const isApiLoader = (execute: ConversationTool["execute"]): boolean => loaders.has(execute);
export const loadApiName = "load_api";
const parameters = { type: "object", properties: {
  module: { type: "string", minLength: 1, description: "Exact module name from the available read-only module directory." },
  methods: { anyOf: [
    { type: "null", description: "Return only this module's read method name/description directory." },
    { type: "array", minItems: 1, items: { type: "string", minLength: 1 }, description: "Distinct exact read method names; return their complete declarations in this order." },
  ] },
}, required: ["module", "methods"], additionalProperties: false } satisfies JSONSchema7;
const summary = { type: "object", properties: { name: { type: "string" }, description: { type: "string" } },
  required: ["name", "description"], additionalProperties: false } satisfies JSONSchema7;
// Schemas are returned as data, each retaining its complete document and local reference scope.
const schemaDocument: JSONSchema7 = { type: "object", additionalProperties: true, description: "Complete JSON Schema document with its original annotations and local definitions; resolve references within this document." };
const resultSchema = { anyOf: [
  { type: "object", properties: { module: { type: "string" }, type: { const: "methods" }, methods: { type: "array", items: summary } },
    required: ["module", "type", "methods"], additionalProperties: false },
  { type: "object", properties: { module: { type: "string" }, type: { const: "declarations" }, methods: { type: "array", minItems: 1, items: {
    type: "object", properties: { ...summary.properties, kind: { const: "read" }, parameters: schemaDocument, resultSchema: schemaDocument },
    required: ["name", "description", "kind", "parameters", "resultSchema"], additionalProperties: false,
  } } }, required: ["module", "type", "methods"], additionalProperties: false },
] } satisfies JSONSchema7;
export const discoveryInstructions = "Available read-only modules (name and description only) are listed below. Use load_api({module, methods: null}) for a module's read method directory, or load_api({module, methods: [methodName, ...]}) for selected complete declarations. Known method names can be requested directly. Documentation only: loading does not register, authorize or enable methods and is not required for execution. Use the latest successful complete declaration for the same module/method as the reference; history remains append-only. On argument mismatch, consult load_api again. Write tools retain their own native declarations and approval policy.\n";

export function createApiLoader(modules: readonly CapturedOperationSource[]): ConversationTool {
  const inventory = new Map(modules.map(module => [module.name, module]));
  const tool: ConversationTool = {
    name: loadApiName, kind: "read", parameters, resultSchema,
    description: "Read API documentation for the host-authorized read-only modules used by the code tool. methods: null returns a name/description method directory; a nonempty array returns selected complete AgentMethod declarations as raw input/result JSON Schema documents, including field descriptions and local definitions. Known names may be requested directly. No imports, service calls, registration, permissions or loading state. Use the latest successful complete declaration for a method as reference. Unknown modules/methods, write methods and duplicate selections fail as a whole. Results exceeding 1,000,000 UTF-8 JSON bytes fail without truncation; request fewer methods.",
    execute(args) {
      const input = conversationJson(args, 1_000_000);
      if (!compiled.validateArguments(input)) throw new TypeError("load_api requires a module and methods: null or a nonempty array of method names.");
      const request = input as { module: string; methods: string[] | null };
      const module = inventory.get(request.module);
      if (!module) throw new TypeError("Unknown read-only API module. Use a name from the available module directory.");
      let result;
      if (request.methods === null) result = { module: module.name, type: "methods", methods: module.methods.map(({ name, description }) => ({ name, description })) };
      else {
        if (new Set(request.methods).size !== request.methods.length) throw new TypeError("Duplicate API method selection. Select distinct read method names.");
        const methods = new Map(module.methods.map(method => [method.name, method]));
        result = { module: module.name, type: "declarations", methods: request.methods.map(name => {
          const method = methods.get(name);
          if (!method) throw new TypeError("Unknown or non-read API method. Request the module's method directory with methods: null.");
          const { description, kind, parameters, resultSchema } = method;
          return { name, description, kind, parameters, resultSchema };
        }) };
      }
      // A batch is all-or-nothing. The separate documentation budget never changes CodeMode output limits.
      let captured;
      try { captured = conversationJson(result, 1_000_000); }
      catch { throw new TypeError("API documentation exceeds the safe JSON response budget (1,000,000 bytes, bounded depth/nodes). Request fewer methods."); }
      return captureToolResult({ status: "completed", result: captured }, compiled);
    },
  };
  const compiled = captureTools([tool]).tools[0];
  loaders.add(tool.execute);
  return Object.freeze({ ...tool, parameters: compiled.parameters, resultSchema: compiled.resultSchema });
}
