/** Validate and capture a host's Codex selection; no authentication or transport is initialized here. */
import { isProxy } from "node:util/types";
import { getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { LlmCallError } from "../errors.ts";
import { maxTimeoutMs } from "../limits.ts";
import { captureCredentials, type CredentialStore } from "./credentials.ts";

export type LlmModelConfig = Readonly<{ id: string; thinking: ModelThinkingLevel }>;
export type LlmServiceOptions = Readonly<{ credentials: CredentialStore; model: LlmModelConfig; timeoutMs: number }>;
export type ModelSettings = Readonly<{ provider: "openai-codex"; model: string; thinking: ModelThinkingLevel; reasoning: string }>;

export function codexModel(provider: ReturnType<typeof openaiCodexProvider>, id: unknown) {
  const model = provider.getModels().find(model => model.id === id && model.type === "chat" && model.api === "openai-codex-responses");
  if (!model) throw new LlmCallError("CONFIGURATION", "model.id must identify a supported openai-codex model.");
  return model;
}

function fields(value: unknown, allowed: readonly string[], invalid: (field?: PropertyKey) => Error) {
  if (!value || typeof value !== "object" || isProxy(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw invalid();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== "string" || !allowed.includes(key) || !descriptors[key].enumerable || !Object.hasOwn(descriptors[key], "value")) throw invalid(key);
  }
  Object.setPrototypeOf(descriptors, null);
  return descriptors;
}

export function captureServiceOptions(options: unknown) {
  const invalidTimeout = () => new LlmCallError("CONFIGURATION", `timeoutMs must be a positive safe integer no greater than ${maxTimeoutMs}.`);
  const service = fields(options, ["credentials", "model", "timeoutMs"], key =>
    key === "timeoutMs" ? invalidTimeout() : new TypeError("Use credentials, model and timeoutMs as the only Service options."));
  const credentials = captureCredentials(service.credentials?.value);
  const selection = fields(service.model?.value, ["id", "thinking"],
    () => new LlmCallError("CONFIGURATION", "Service model must be an object with id and thinking."));
  const model = codexModel(openaiCodexProvider(), selection.id?.value);
  const thinking: unknown = selection.thinking?.value;
  const levels = getSupportedThinkingLevels(model);
  const level = levels.find(level => level === thinking);
  if (!level) throw new LlmCallError("CONFIGURATION", `model.thinking must be supported by ${model.id}: ${levels.join(", ")}.`);
  const timeoutMs: unknown = service.timeoutMs?.value;
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeoutMs) throw invalidTimeout();
  const settings: ModelSettings = Object.freeze({ provider: "openai-codex", model: model.id, thinking: level,
    reasoning: model.thinkingLevelMap?.[level] ?? (level === "off" ? "none" : level) });
  return { credentials, settings, timeoutMs };
}
