type Credential =
  | { type: "api_key"; key?: string; env?: Record<string, string> }
  | { type: "oauth"; refresh: string; access: string; expires: number; [key: string]: unknown };

interface CredentialInfo {
  providerId: string;
  type: Credential["type"];
}

interface AuthOperationOptions {
  signal?: AbortSignal;
}

/** Host-owned credential storage keyed by provider ID. */
export interface CredentialStore {
  read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined>;
  list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]>;
  modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: AuthOperationOptions): Promise<Credential | undefined>;
  delete(providerId: string, options?: AuthOperationOptions): Promise<void>;
}

export type LlmModelConfig = Readonly<{ id: string; thinking: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" }>;
export type LlmServiceOptions = Readonly<{ credentials: CredentialStore; model: LlmModelConfig; timeoutMs: number }>;
