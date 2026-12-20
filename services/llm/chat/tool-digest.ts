/** Stable digest of the complete tool contract, without a provider or execution dependency. */
import { createHash } from "node:crypto";
import type { JsonValue } from "@lychee-tools/contract";
import { captureChatJson } from "./input.ts";
import { stringifyChatJson } from "./json.ts";
function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return stringifyChatJson(value);
}
export function chatToolsSha256(tools: unknown): string { return createHash("sha256").update(canonical(captureChatJson(tools))).digest("hex"); }
