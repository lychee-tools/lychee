/** Gmail REST transport and in-memory OAuth session, shared by a Service's clients. */
import { fail } from "./errors.js";
import type { GmailCredentials } from "./types.js";
import { list, nonempty, record } from "./values.js";

const threadsUrl = "https://gmail.googleapis.com/gmail/v1/users/me/threads";
const tokenUrl = "https://oauth2.googleapis.com/token";
// Gmail partial responses can select header fields, not filter header rows by name.
const summaryFields = "id,messages(id,threadId,snippet,payload(headers(name,value)))";
const requestOptions = { redirect: "error", cache: "no-store" } as const;

export interface MailTransport {
  searchPage(query: string, cursor?: string): Promise<unknown>;
  getThread(id: string): Promise<unknown>;
}

type Token = { value: string; refreshAt: number };

async function send(url: string | URL, init: RequestInit): Promise<Response> {
  try { return await fetch(url, { ...requestOptions, ...init }); }
  catch { return fail("READ_FAILED"); }
}

async function discard(response: Response) {
  try { await response.body?.cancel(); } catch { /* An error body is never used. */ }
}

export function createTransport(credentials: GmailCredentials): MailTransport {
  let token: Token | undefined, refreshing: Promise<Token> | undefined;
  async function exchange(): Promise<Token> {
    try {
      const started = performance.now();
      const response = await send(tokenUrl, { method: "POST", body: new URLSearchParams({
        grant_type: "refresh_token", client_id: credentials.clientId,
        client_secret: credentials.clientSecret, refresh_token: credentials.refreshToken,
      }) });
      if (!response.ok) { await discard(response); return fail("READ_FAILED"); }
      const fields = record(await response.json()), value = nonempty(fields.access_token), lifetime = fields.expires_in;
      if (!/^[A-Za-z0-9._~+/-]+=*$/.test(value) || typeof lifetime !== "number" || !Number.isSafeInteger(lifetime)
        || lifetime <= 0 || lifetime > Number.MAX_SAFE_INTEGER / 1000) fail("READ_FAILED");
      const milliseconds = lifetime * 1000;
      return { value, refreshAt: started + milliseconds - Math.min(60_000, milliseconds / 2) };
    } catch { return fail("READ_FAILED"); }
  }
  function accessToken(): Promise<Token> {
    if (refreshing) return refreshing;
    if (token && performance.now() < token.refreshAt) return Promise.resolve(token);
    refreshing = exchange().then(fresh => token = fresh).finally(() => { refreshing = undefined; });
    return refreshing;
  }
  async function get(url: URL): Promise<unknown> {
    const sendWith = (access: Token) => send(url, { headers: { Authorization: `Bearer ${access.value}` } });
    let access = await accessToken(), response = await sendWith(access);
    if (response.status === 401) {
      // A late 401 must not invalidate a fresher token obtained by another read.
      if (token === access) token = undefined;
      await discard(response);
      access = await accessToken();
      response = await sendWith(access);
    }
    if (!response.ok) {
      if (response.status === 401 && token === access) token = undefined;
      await discard(response);
      return fail("READ_FAILED");
    }
    // A broken stream is a read failure; a complete non-JSON result is an invalid response.
    let json: string;
    try { json = await response.text(); } catch { return fail("READ_FAILED"); }
    try { return JSON.parse(json) as unknown; } catch { return fail("INVALID_RESPONSE"); }
  }
  function getThread(id: string, fields?: string) {
    // WHATWG URLs normalize dot segments even when percent-encoded.
    if (id === "." || id === "..") fail("INVALID_REQUEST");
    const url = new URL(`${threadsUrl}/${encodeURIComponent(id)}`);
    url.searchParams.set("format", "full");
    if (fields) url.searchParams.set("fields", fields);
    return get(url);
  }
  return {
    async searchPage(query, cursor) {
      const url = new URL(threadsUrl);
      url.searchParams.set("q", query);
      url.searchParams.set("maxResults", "50");
      if (cursor !== undefined) url.searchParams.set("pageToken", cursor);
      const source = record(await get(url));
      const ids = list(source.threads === undefined ? [] : source.threads).map(value => {
        const id = nonempty(record(value).id);
        if (id === "." || id === "..") fail("INVALID_RESPONSE");
        return id;
      });
      const threads: unknown[] = [];
      for (const id of ids) {
        const detail = record(await getThread(id, summaryFields));
        if (detail.id !== id) fail("INVALID_RESPONSE");
        threads.push(detail);
      }
      return { threads, nextPageToken: source.nextPageToken };
    },
    getThread: id => getThread(id),
  };
}
