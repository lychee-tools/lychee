/** Global fetch mock for Gmail library tests; all requests stay offline. */
import assert from "node:assert/strict";
import { afterEach, mock } from "node:test";
import { createAuditScope, createClient, type AuditScope } from "@lychee-tools/contract";
import { createGmailService, type GmailAuditEntry, type GmailService } from "@lychee-tools/service-gmail";
import { credentials, service } from "./fixtures.ts";

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;
export const tokenUrl = "https://oauth2.googleapis.com/token";
export const threadPath = "/gmail/v1/users/me/threads";
export const json = (value: unknown) => Response.json(value);
export const token = (access_token = "fake-access", expires_in = 3600) => json({ access_token, expires_in });
export function installFetch(handle: Handler) {
  return mock.method(globalThis, "fetch", (input: string | URL, init?: RequestInit) => handle(new URL(input), init));
}
type RecordGmail = (entry: GmailAuditEntry) => Promise<void>;
export function gmailScope(record: RecordGmail = async () => {}) {
  return createAuditScope({ record: (_source, entry) => record(entry as GmailAuditEntry) });
}

let owned = new AsyncDisposableStack();
afterEach(async () => {
  try { await owned.disposeAsync(); }
  finally { owned = new AsyncDisposableStack(); mock.restoreAll(); }
});

// Routine healthy-scope tests can use automatic teardown; fault tests own their scope explicitly.
export async function managedClient(service: GmailService, record?: RecordGmail) {
  const scope = owned.use(gmailScope(record));
  return owned.use(await createClient({ service, scope, source: "gmail" }));
}

export async function fetchClient(bound: string, load: () => Promise<ReturnType<typeof service>>,
  options: { record?: RecordGmail; scope?: never } | { scope: AuditScope; record?: never } = {}) {
  const details = new Map<string, unknown>();
  let mail: ReturnType<typeof service>;
  installFetch(async (url, init) => {
    if (url.href === tokenUrl) { mail = await load(); return token(); }
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fake-access");
    assert.equal(url.origin, "https://gmail.googleapis.com");
    if (url.pathname === threadPath) {
      const cursor = url.searchParams.get("pageToken") ?? undefined;
      const page = await mail.searchThreads(bound, url.searchParams.get("q")!, Number(url.searchParams.get("maxResults")), cursor);
      if (!page || typeof page !== "object" || !Array.isArray(Reflect.get(page, "threads"))) return json(page);
      const rows = Reflect.get(page, "threads") as unknown[];
      return json({ threads: rows.map(row => {
        if (!row || typeof row !== "object") return row;
        const id = Reflect.get(row, "id") as string;
        details.set(id, row);
        return { id };
      }), nextPageToken: Reflect.get(page, "nextPageToken") });
    }
    const id = decodeURIComponent(url.pathname.slice(threadPath.length + 1));
    return json(url.searchParams.has("fields") ? details.get(id) : await mail.getThread(bound, id, false));
  });
  const gmail = createGmailService({ credentials });
  return options.scope ? createClient({ service: gmail, scope: options.scope, source: "gmail" }) : managedClient(gmail, options.record);
}
export const client = (bound: string, mail: ReturnType<typeof service>) => fetchClient(bound, async () => mail);
