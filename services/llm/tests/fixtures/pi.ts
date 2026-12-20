/** Offline test helpers for the concrete Pi SDK and synchronous request-preparation boundaries. */
import { mock } from "node:test";
import { emptyCredentials } from "./credentials.ts";
import type { Model, Models } from "@earendil-works/pi-ai";
import { PiClient, piRuntime } from "../../pi/client.ts";
import { createLlmClient } from "../../client.ts";
import type { ModelSettings } from "../../pi/settings.ts";

const settings: ModelSettings = { provider: "openai-codex", model: "gpt-6-luna", thinking: "medium", reasoning: "medium" };
import type { LlmClient, LlmClientOptions } from "../../types.ts";

export type PiPreparation = Pick<PiClient, "prepare">;

/** Mock only the concrete SDK initializer and fetch. The real PiClient still constructs/parses requests. */
export function mockSdk(load: (signal: AbortSignal) => Promise<{
  model: Model<"openai-codex-responses">;
  runtime: Pick<Models, "complete"> & Partial<Pick<Models, "getAuth" | "checkAuth">>;
}>, fetcher: typeof fetch = async () => { throw new Error("Unexpected network request in SDK fixture"); }): PiClient {
  // Incomplete SDK objects are deliberate fault-injection fixtures.
  const loading = mock.method(piRuntime, "load", load as typeof piRuntime.load);
  const http = mock.method(globalThis, "fetch", fetcher);
  try { return new PiClient(emptyCredentials(), settings); }
  finally { http.mock.restore(); loading.mock.restore(); }
}

/**
 * Exercise the internal client with controlled prepared requests. Overrides exist only during
 * synchronous capture/preparation, then disappear before audit/IO awaits; concurrent clients remain isolated.
 * Production has no constructor argument or configurable factory for these test doubles.
 */
export function mockPiClient(preparation: PiPreparation, options: LlmClientOptions = {}, timeoutMs = 300_000): LlmClient {
  const client = createLlmClient(emptyCredentials(), settings, timeoutMs, options);
  const prepare = preparation.prepare.bind(preparation);
  function invoke<T>(call: () => T): T {
    const structured = mock.method(PiClient.prototype, "prepare", prepare);
    try { return call(); }
    finally { structured.mock.restore(); }
  }
  return {
    generate(...args) { return invoke(() => Reflect.apply(client.generate, client, args)); },
    search(...args) { return invoke(() => Reflect.apply(client.search, client, args)); },
    [Symbol.asyncDispose]: () => client[Symbol.asyncDispose](),
  };
}
