/** Capture and validate explicit tool contracts for conversation and nested code calls. */
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { schemaToType, type CodemodeJsonSchema } from "@earendil-works/pi-codemode";
import { isProxy } from "node:util/types";
import { Compile } from "typebox/compile";
import { Type } from "typebox";
import { chatParameterLimits, type ChatFunctionTool } from "@lychee-tools/contract";
import { closed, definitions, jsonObject, nonempty } from "../schema.ts";
import type { JSONSchema7 as JsonSchema } from "json-schema";
import { conversationToolResultSchema } from "./contracts.ts";
import { error } from "../errors.ts";
import { argument, properties } from "../value.ts";
import { conversationJson, freezeJson } from "./json.ts";
export { freezeJson } from "./json.ts";
import { writeBindingFor } from "./write-binding.ts";
import { jsonEquality } from "./schema-equality.ts";
import { assertBusinessReferences } from "./business-schema.ts";
import type { ConversationTool } from "./types.ts";
import type { ConversationToolResult } from "./contracts.ts";

/** A union's unrelated branches often fail first. Prefer an existing Ajv error from branches
 * whose primitive const discriminants match the captured value, without revalidating arguments.
 * This is schema-driven and independent of tool names, business fields and action registries. */
function matchingBranch(schema: JsonSchema, value: unknown, schemaPath: string, instancePath: string): boolean {
  if (!schemaPath.startsWith("#/") || schemaPath.length > 8192 || instancePath.length > 8192) return true;
  const decode = (part: string) => part.replace(/~1/g, "/").replace(/~0/g, "~");
  const parts = schemaPath.slice(2).split("/").map(decode), path = instancePath.split("/").slice(1).map(decode);
  let node: unknown = schema, input: unknown = value, position = 0;
  const field = (object: unknown, key: string): unknown => object !== null && typeof object === "object"
    ? Object.getOwnPropertyDescriptor(object, key)?.value : undefined;
  for (let i = 0; i < parts.length && i < 128; i++) {
    const token = parts[i];
    if (token === "properties" && i + 1 < parts.length) {
      const key = parts[++i]; node = field(field(node, "properties"), key); input = field(input, key); position++;
    } else if (token === "items") {
      node = field(node, "items"); input = field(input, path[position++] ?? "");
    } else if (token === "anyOf" && i + 1 < parts.length) {
      node = field(field(node, "anyOf"), parts[++i]);
      const properties = field(node, "properties");
      if (properties && typeof properties === "object" && input && typeof input === "object") {
        for (const [key, property] of Object.entries(properties)) {
          const descriptor = property && typeof property === "object" ? Object.getOwnPropertyDescriptor(property, "const") : undefined;
          const actual = Object.getOwnPropertyDescriptor(input, key);
          if (descriptor && actual && (descriptor.value === null || ["string", "number", "boolean"].includes(typeof descriptor.value))
            && actual.value !== descriptor.value) return false;
        }
      }
    } else break;
  }
  return true;
}
/** Private validator extension: capture a bounded Ajv reason synchronously, never mutable error arrays. */
type ToolSchemaValidator = ((value: unknown) => boolean) & { issue(value: unknown): string | undefined };
export function compileToolSchema(schema: JsonSchema, businessParameters = false): ToolSchemaValidator {
  try {
    if (Object.hasOwn(schema, "$async")) throw new Error("Async schema");
    const ajv = new Ajv({ strict: true, ownProperties: true, coerceTypes: false, useDefaults: false, removeAdditional: false });
    addFormats(ajv); jsonEquality(ajv);
    if (businessParameters) assertBusinessReferences(schema, ajv);
    const validate = ajv.compile(schema);
    return Object.assign((value: unknown) => validate(value) === true, {
      issue(value: unknown): string | undefined {
        if (validate(value) === true) return undefined;
        const first = validate.errors?.slice(0, 256).find(entry => matchingBranch(schema, value, entry.schemaPath, entry.instancePath)) ?? validate.errors?.[0];
        const path = first?.instancePath.slice(0, 256) || "/";
        const constraint = first?.message?.slice(0, 384) ?? "must match the declared schema";
        const property = first?.keyword === "additionalProperties" ? ` (${String(first.params.additionalProperty).slice(0, 128)})` : "";
        return `Invalid tool arguments at ${path}: ${constraint}${property} [${first?.schemaPath.slice(0, 192) ?? "#"}]`.slice(0, 1024).toWellFormed();
      },
    });
  } catch { throw error("INVALID_ARGUMENT", "conversation.tool_schema"); }
}
/** Only render safely captured, Ajv-compiled schemas; this is not a runtime validation contract. */
function nativeToolDescription(description: string, resultSchema: JsonSchema): string {
  // The SDK receives the complete captured schema; rendering is separate from validation.
  const hint = schemaToType(resultSchema as CodemodeJsonSchema);
  // Indentation cannot be terminated by backtick fences in schema descriptions or literal values.
  return description + "\n\nSuccessful tool result type (the result field when status is completed):\n\n    " + hint.replace(/\r\n?|\n/g, "\n    ") +
    "\n\nResponses function_call_output carries call_id separately and JSON { status, result, review? }. Read review.decision and review.reason as saved human feedback for that call, not authorization for later calls. The successful result schema applies only when status is completed; failed/skipped use independent evidence. After partial success, failure, or skips, inspect current state before replanning; new writes require new calls and fresh approval. Never retry or roll back an old approved set automatically.\n" +
    "Nested CodeMode method Promise types still describe their raw return values, not this native wrapper.\n" +
    "This TypeScript hint follows the SDK renderer, not full validation: pattern, format, and other constraints remain locally enforced; SDK limitations may leave some schema structures or annotations unexpressed.";
}
const toolFields = {
  name: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,64}(?![\\s\\S])" }),
  description: nonempty, parameters: jsonObject,
};
const toolOptions = { ...closed, $defs: definitions };
const checkTool = Compile(Type.Object(toolFields, toolOptions));
const checkResult = Compile(conversationToolResultSchema);
export type CapturedTool = ConversationTool & {
  validateArguments: ToolSchemaValidator; validateResult(value: unknown): boolean;
};
export const maxToolCount = 64;
export function captureTools(input: unknown): { tools: readonly CapturedTool[]; declarations: readonly ChatFunctionTool[] } {
  argument(!isProxy(input) && Array.isArray(input) && Object.getPrototypeOf(input) === Array.prototype && input.length <= maxToolCount);
  const fields = Object.getOwnPropertyDescriptors(input), keys = Reflect.ownKeys(fields);
  argument(keys.length === input.length + 1);
  const names = new Set<string>(), tools: CapturedTool[] = [], declarations: ChatFunctionTool[] = [];
  for (let i = 0; i < input.length; i++) {
    const field = fields[String(i)]; argument(field && Object.hasOwn(field, "value") && field.enumerable);
    argument(!isProxy(field.value));
    const tool = properties(field.value, ["name", "description", "parameters", "resultSchema", "execute", "kind"]);
    argument(typeof tool.execute === "function");
    argument(!Object.hasOwn(tool, "kind") || tool.kind === "read" || tool.kind === "write");
    const declaration: unknown = {
      name: conversationJson(tool.name, 1_000_000),
      description: conversationJson(tool.description, 1_000_000),
      parameters: conversationJson(tool.parameters, chatParameterLimits.bytes, "INVALID_ARGUMENT", chatParameterLimits),
    };
    argument(checkTool.Check(declaration)); argument(!names.has(declaration.name)); names.add(declaration.name);
    const parameters = declaration.parameters;
    argument(parameters.type === "object");
    const resultSchema = conversationJson(tool.resultSchema, 1_000_000) as JsonSchema;
    argument(resultSchema && typeof resultSchema === "object" && !Array.isArray(resultSchema));
    const validateArguments = compileToolSchema(parameters as JsonSchema, true), validateResult = compileToolSchema(resultSchema);
    freezeJson(declaration); freezeJson(resultSchema);
    // Bound the generated text independently of the original business schema.
    const description = conversationJson(nativeToolDescription(declaration.description, resultSchema), 1_000_000);
    argument(typeof description === "string");
    const admitted = { ...declaration, description, type: "function" } satisfies ChatFunctionTool;
    freezeJson(admitted);
    const captured = Object.freeze({ ...declaration, kind: tool.kind as ConversationTool["kind"] ?? "read", parameters, resultSchema,
      execute: tool.execute as ConversationTool["execute"], validateArguments, validateResult });
    writeBindingFor(captured); // Registered adapters keep their captured identity and schemas; names alone carry no capability.
    tools.push(captured);
    declarations.push(admitted);
  }
  return Object.freeze({ tools: Object.freeze(tools), declarations: Object.freeze(declarations) });
}
/** Capture immediately at the return boundary, before draining any asynchronous work. */
export function captureToolResult(value: unknown, tool: Pick<CapturedTool, "validateResult">): ConversationToolResult {
  const captured: unknown = conversationJson(value, 100_000_000);
  if (!checkResult.Check(captured) || captured.status === "completed" && !tool.validateResult(captured.result)) throw error("INVALID_ARGUMENT", "conversation.tool_result");
  return captured;
}
