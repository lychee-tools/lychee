/** Text and function subset of Open Responses shared by executors and chat providers. */

type TextMessage = { type?: "message"; role: "user" | "developer" | "assistant"; content: string };

interface OutputTextParam {
  type: "output_text";
  text: string;
  annotations?: readonly unknown[];
}

interface OutputText extends OutputTextParam {
  logprobs?: readonly unknown[];
}

interface AssistantMessageParam {
  type: "message";
  id: string;
  role: "assistant";
  status?: "completed";
  content: readonly OutputTextParam[];
  phase?: "commentary" | "final_answer";
}

interface AssistantMessage extends AssistantMessageParam {
  content: readonly OutputText[];
}

interface ReasoningItem {
  type: "reasoning";
  id: string;
  summary: readonly { type: "summary_text"; text: string }[];
  encrypted_content?: string | null;
}

interface FunctionCall {
  type: "function_call";
  id?: string;
  call_id: string;
  name: string;
  arguments: string;
  status?: "completed";
}

interface FunctionCallOutput {
  type: "function_call_output";
  call_id: string;
  output: string;
}

export type ChatOutputItem = AssistantMessage | ReasoningItem | FunctionCall;
export type ChatInputItem = TextMessage | AssistantMessageParam | ReasoningItem | FunctionCall | FunctionCallOutput;

export interface ChatFunctionTool {
  type: "function";
  name: string;
  description: string;
  /** Caller-supplied JSON Schema for the function arguments. */
  parameters: Readonly<Record<string, unknown>>;
  strict?: boolean;
}
