/** Shared official Codex OAuth/HTTP boundary for native search and chat. No provider routing or retries. */
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { modelAbortCode } from "../request-abort.ts";
import { responseByteLimits } from "../limits.ts";
import { LlmCallError, errorDetails, publicError } from "../errors.ts";
import type { JsonObject, LlmError } from "../types.ts";

export type CodexRuntime = Pick<Models, "getAuth" | "checkAuth">;
const endpoint = "https://chatgpt.com/backend-api/codex/responses";
function official(baseUrl: string): void {
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new LlmCallError("CONFIGURATION", "Invalid Codex endpoint configuration."); }
  if (url.origin !== "https://chatgpt.com" || url.username || url.password || url.search || url.hash
    || !["/backend-api", "/backend-api/codex/responses"].includes(url.pathname.replace(/\/+$/, ""))) {
    throw new LlmCallError("CONFIGURATION", "The official Codex endpoint is required.");
  }
}
function accountId(token: string): string {
  try {
    const value = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"))["https://api.openai.com/auth"]?.chatgpt_account_id;
    if (typeof value !== "string" || !value.trim()) throw new Error();
    return value;
  } catch { throw new LlmCallError("AUTHENTICATION", "Codex subscription account information is missing."); }
}
type Failure = { status: "failed"; error: LlmError; diagnostics: JsonObject };
export async function openCodexResponse(runtime: CodexRuntime, model: Model<Api>, body: JsonObject,
  signal: AbortSignal, fetcher: typeof fetch, encodeBody: (value: JsonObject) => string = JSON.stringify): Promise<{ response: Response; redact(value: string): string } | { failure: Failure }> {
  let phase = "authentication", token: string | undefined;
  const redact = (text: string) => token ? text.replaceAll(token, "[REDACTED]") : text;
  try {
    official(model.baseUrl); signal.throwIfAborted();
    const check = await runtime.checkAuth(model.provider, { signal });
    signal.throwIfAborted();
    if (check?.type !== "oauth") throw new LlmCallError("AUTHENTICATION", "Codex subscription OAuth is required.");
    const resolved = await runtime.getAuth(model, { signal });
    if (!resolved?.auth.apiKey) throw new LlmCallError("AUTHENTICATION", "Codex authentication is unavailable.");
    official(resolved.auth.baseUrl ?? model.baseUrl);
    token = resolved.auth.apiKey;
    const headers = new Headers();
    for (const [key, value] of Object.entries(resolved.auth.headers ?? {})) if (value !== null) headers.set(key, value);
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("chatgpt-account-id", accountId(token));
    headers.set("originator", "pi"); headers.set("OpenAI-Beta", "responses=experimental");
    headers.set("Content-Type", "application/json"); headers.set("Accept", "text/event-stream");
    signal.throwIfAborted(); phase = "request";
    const response = await fetcher(endpoint, { method: "POST", headers, body: encodeBody(body), signal, redirect: "error" });
    if (!response.ok) {
      const reader = response.body?.getReader(); let detail = "", size = 0;
      const limit = responseByteLimits.errorPreview + Buffer.byteLength(token), decoder = new TextDecoder();
      const cancel = () => { void reader?.cancel().catch(() => {}); };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        while (reader && size < limit) {
          signal.throwIfAborted();
          const { done, value } = await reader.read(); if (done) break;
          const take = value.subarray(0, limit - size); size += take.length; detail += decoder.decode(take, { stream: true });
        }
        detail += decoder.decode(); signal.throwIfAborted();
      } finally { signal.removeEventListener("abort", cancel); cancel(); reader?.releaseLock(); }
      const code = [401, 403].includes(response.status) ? "AUTHENTICATION" : response.status === 429 ? "RATE_LIMIT" : "TRANSPORT";
      return { failure: { status: "failed", error: publicError(code), diagnostics: { phase, httpStatus: response.status, error: redact(detail).slice(0, responseByteLimits.errorPreview).toWellFormed() } } };
    }
    const contentType = response.headers.get("content-type");
    if (contentType && contentType.split(";")[0].trim().toLowerCase() !== "text/event-stream") {
      void response.body?.cancel().catch(() => {});
      throw new LlmCallError("TRANSPORT", "Expected an SSE response.");
    }
    return { response, redact };
  } catch (error) {
    const code = signal.aborted ? modelAbortCode(signal) : error instanceof LlmCallError ? error.code : phase === "authentication" ? "AUTHENTICATION" : "TRANSPORT";
    const detail = phase === "authentication" ? { name: "Error", message: publicError(code).message } : errorDetails(error);
    return { failure: { status: "failed", error: publicError(code), diagnostics: { phase,
      error: Object.fromEntries(Object.entries(detail).map(([key, value]) => [key, redact(value)])) } } };
  }
}
