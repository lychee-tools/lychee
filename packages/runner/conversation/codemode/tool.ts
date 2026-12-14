/** Explicit JSON query tool backed directly by pi-codemode's fresh QuickJS worker sandbox. */
import { CodemodeSandbox, renderDeclarations, type CodemodeJsonSchema, type CodemodeResult } from "@earendil-works/pi-codemode";
import type { JsonValue } from "@lychee-tools/contract";
import { stringifyJson } from "../../json.ts";
import { diagnostic } from "../../diagnostic.ts";
import { argument } from "../../value.ts";
import { conversationJson } from "../json.ts";
import { errorString, guestFailureMessage } from "../failure.ts";
import { captureTools } from "../tools.ts";
import type { ConversationTool, ConversationToolContext } from "../types.ts";
import type { ConversationToolResult } from "../contracts.ts";
import { CodeInvocation } from "./calls.ts";
import type { CapturedAgent, CapturedOperationSource } from "../operations.ts";
import { createApiLoader, discoveryInstructions } from "./load-api.ts";

const memoryLimitBytes = 64 * 1024 * 1024, outputBytes = 64 * 1024;
const titleDescription = "Briefly describe what this call intends to do in the user's language, aiming for 10–20 visible characters, not words. Use intent wording, not completed claims such as 'already completed', 'already found', or 'already modified'. This model-written title is display text only, not code, authority, or an execution result; its length is guidance, not an execution constraint.";
const parameters = { type: "object", properties: {
  title: { type: "string", description: titleDescription }, code: { type: "string", minLength: 1 },
}, required: ["title", "code"], additionalProperties: false };
const resultSchema = { type: "object", properties: { value: {}, output: { type: "array", items: { type: "string" } } },
  required: ["value", "output"], additionalProperties: false };
function failed(code: string, message: string): ConversationToolResult { return { status: "failed", result: { code, message } }; }
function compact(result: CodemodeResult, timeoutMs: number): ConversationToolResult {
  if (result.output.some(item => item.type !== "text")) return failed("IMAGES_UNSUPPORTED", "Images are unsupported; return a small JSON value or text instead.");
  const output = result.output.map(item => item.type === "text" ? item.text : "");
  let payload: JsonValue;
  if (result.ok) payload = { value: result.value === undefined ? null : result.value as JsonValue, output };
  else {
    const messages = {
      script: "JavaScript failed; fix the generated code and retry.", timeout: `Script exceeded the host wall-clock deadline (${timeoutMs} ms, including nested waits). New calls are closed; admitted host requests and audits are drained, not cancelled or retried.`,
      aborted: "Script cancelled; admitted host calls have been drained.", sandbox: "JavaScript sandbox execution failed.",
    };
    // SDK classification is control state, not a code copied from a thrown business Error.
    const message = result.error.kind === "script" || result.error.kind === "sandbox"
      ? errorString(result.error, "message", 1024) ?? messages[result.error.kind] : messages[result.error.kind];
    const stack = result.error.kind === "script" ? errorString(result.error, "stack", 32_768) : undefined;
    const frames = stack ? stack.split("\n").filter(line => /\(codemode\.js:\d+(?::\d+)?\)/.test(line)).slice(0, 12).join("\n").slice(0, 2048).toWellFormed() : "";
    payload = { code: `CODE_${result.error.kind.toUpperCase()}`, message, ...(frames ? { stack: frames } : {}), output };
  }
  // SDK bridge values are decoded JSON; measure UTF-8 and all text/console items together.
  if (Buffer.byteLength(stringifyJson(payload)) > outputBytes) return failed("OUTPUT_TOO_LARGE", "Returned value and text/console output exceed 64 KiB of JSON; filter, summarize, or return fewer fields and retry.");
  try { return { status: result.ok ? "completed" : "failed", result: conversationJson(payload, outputBytes) }; }
  catch { return failed("INVALID_OUTPUT", "Return a finite, valid JSON value with bounded depth and size."); }
}
function buildCodeTool(agent: CapturedAgent, modules: readonly CapturedOperationSource[], declarations: string): ConversationTool {
  const { sourceLimits, sourceInstructions, timeoutMs } = agent;
  const instructions = "Provide title and code together in this tool call. " + titleDescription + " Run JavaScript as an async function body: await <module>.<method>({ ...input }), use ordinary map/filter/push, and return a small JSON value. " +
    "Pass one object to every method, including {} for methods with no input fields. Await every declared method, including synchronous host functions; failures reject and can be caught. Use text(value) or console output sparingly. " +
    "Only declared namespace methods are available; tools and ALL_TOOLS are empty. No ambient host/network/file access. Images are unsupported. " +
    `Fresh sandbox and ephemeral store each call; ${timeoutMs} ms wall-clock including host waits (also pure computation; no separate CPU budget), 64 MiB guest heap, 64 KiB combined returned/output JSON. ` +
    sourceInstructions.map(text => text + " ").join("") +
    "Dynamic dictionary and recursive type hints may be unknown; pass actual JSON objects, not JSON strings. " +
    "undefined return becomes null; oversized output fails rather than truncates.\n\n";
  // Capture the generated outer declaration using the same public tool rules, without starting a sandbox.
  const captured = captureTools([{ kind: "read", name: agent.name, description: agent.description + "\n\n" + instructions + declarations,
    parameters, resultSchema, async execute(args: { [key: string]: JsonValue }, context: ConversationToolContext) {
      const input = conversationJson(args, 100_000_000);
      argument(input !== null && typeof input === "object" && !Array.isArray(input) && Object.keys(input).length === 2
        && typeof input.title === "string" && typeof input.code === "string" && !!input.code.trim());
      const invocation = new CodeInvocation(context, sourceLimits);
      let sandbox: CodemodeSandbox | undefined, result: CodemodeResult;
      try {
        try {
          sandbox = new CodemodeSandbox({ timeoutMs, memoryLimitBytes, globals: modules.flatMap(module => module.methods.map(method => invocation.global(module, method))) });
          result = await sandbox.execute(input.code, { signal: invocation.signal });
          const captured = compact(result, timeoutMs);
          if (!result.ok) await invocation.log("error", "Code sandbox failed.", { diagnostic: diagnostic(result.error) });
          return captured;
        } catch (cause) {
          const message = guestFailureMessage(cause);
          await invocation.log("error", "Code sandbox dependency failed.", { diagnostic: diagnostic(cause) });
          return failed("CODE_SANDBOX", message);
        }
      } finally {
        // SDK execute/close settle workers, not host callback Promises. Drain both boundaries.
        try { await sandbox?.close(); } finally { await invocation.finish(); }
      }
    } }]).tools[0];
  // Validators stay internal; the public factory returns only the ConversationTool contract.
  return Object.freeze({ kind: "read", name: captured.name, description: captured.description, parameters: captured.parameters,
    resultSchema: captured.resultSchema, execute: captured.execute });
}

/** Eager SDK rendering over the same read inventory, for diagnostics and byte checks. */
export function renderCodeDeclarations(agent: CapturedAgent): string {
  return renderDeclarations({ globals: agent.exposed.flatMap(module => module.methods.filter(method => method.kind === "read").map(method => ({
    name: `${module.name}.${method.name}`, description: method.description,
    inputSchema: method.parameters as unknown as CodemodeJsonSchema, outputSchema: method.resultSchema as CodemodeJsonSchema, execute: () => null,
  }))) });
}

/** Conversation assembly shares one captured inventory between execution and stateless documentation. */
export function createReadTools(agent: CapturedAgent, modules: readonly CapturedOperationSource[]): readonly [ConversationTool, ConversationTool] {
  const directory = JSON.stringify(modules.map(({ name, description }) => ({ name, description })));
  return [buildCodeTool(agent, modules, discoveryInstructions + directory), createApiLoader(modules)];
}
