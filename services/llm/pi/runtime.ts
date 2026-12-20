/** The project registers only the built-in Codex provider; no agent/session/config discovery. */
import { createModels, type Api, type AuthContext, type CredentialStore, type Models } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { LlmCallError, publicError } from "../errors.ts";
import { observeCredentials } from "./credentials.ts";
import { codexModel } from "./settings.ts";
const authContext: AuthContext = Object.freeze({
  env: async () => undefined,
  fileExists: async () => false,
});

export async function loadCodexRuntime(modelId: string, signal: AbortSignal, store: CredentialStore,
  observe: <T>(invoke: () => Promise<T>, cleanup?: boolean) => Promise<T> = invoke => invoke()) {
  signal.throwIfAborted();
  const provider = openaiCodexProvider();
  const model = codexModel(provider, modelId);
  const credentials = observeCredentials(store, observe);
  const models = createModels({ credentials, authContext });
  models.setProvider(provider);
  const runtime: Pick<Models, "complete" | "getAuth" | "checkAuth"> = {
    getAuth: models.getAuth.bind(models), checkAuth: models.checkAuth.bind(models),
    async complete(selected, context, options) {
      let authenticated = false, token: string | undefined;
      // Keep token capture scoped to this request: concurrent calls can use different
      // credentials after Pi login/refresh. OAuth and transport still belong to pi-ai.
      const requestModels = createModels({ credentials, authContext });
      requestModels.setProvider({ ...provider, auth: { oauth: { ...provider.auth.oauth!,
        async toAuth(credential) {
          const auth = await provider.auth.oauth!.toAuth(credential);
          token = auth.apiKey;
          return auth;
        },
      } } });
      const result = await requestModels.complete<Api>(selected, context, { ...options,
        transformHeaders: headers => { authenticated = true; return options?.transformHeaders ? options.transformHeaders(headers) : headers; } });
      // pi-ai returns auth failures as error messages rather than throwing. Classify
      // them by the request boundary, not by parsing potentially secret-bearing prose.
      if (!authenticated) throw new LlmCallError("AUTHENTICATION", publicError("AUTHENTICATION").message);
      if (token && result.errorMessage) return { ...result, errorMessage: result.errorMessage.replaceAll(token, "[REDACTED]") };
      return result;
    },
  };
  return { runtime, model };
}
