/** Gmail REST transport and in-memory OAuth session, shared by a Service's clients. */
import { startDeadline, type Deadline } from "./deadline.js";
import { GmailError, fail } from "./errors.js";
import { createRetryBudget, maxTransientRetries, retryHint, type RetryBudget } from "./retry.js";
import type { GmailCredentials } from "./types.js";
import { list, nonempty, record } from "./values.js";

const threadsUrl = "https://gmail.googleapis.com/gmail/v1/users/me/threads";
const tokenUrl = "https://oauth2.googleapis.com/token";
// Gmail partial responses can select header fields, not filter header rows by name.
const summaryFields = "id,messages(id,threadId,snippet,payload(headers(name,value)))";
const requestOptions = { redirect: "error", cache: "no-store" } as const;
const requestTimeoutMs = 15_000;

export interface MailTransport {
  searchPage(query: string, cursor: string | undefined, budget: Deadline, backoff: RetryBudget): Promise<unknown>;
  getThread(id: string): Promise<unknown>;
}

type Token = { value: string; refreshAt: number };

async function send(url: string | URL, init: RequestInit, budget?: Deadline) {
  budget?.check();
  const attempt = startDeadline(requestTimeoutMs);
  const signal = budget ? AbortSignal.any([attempt.signal, budget.signal]) : attempt.signal;
  const check = () => { attempt.check(); budget?.check(); };
  try {
    const response = await fetch(url, { ...requestOptions, ...init, signal });
    check();
    if (!response.ok) {
      const retryAfterMs = await retryHint(response, init.method === "GET", check);
      check();
      return { status: response.status, retryAfterMs };
    }
    const text = await response.text();
    check();
    return { status: response.status, text };
  } catch { return fail("READ_FAILED"); }
  finally { attempt.stop(); }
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
      if (response.text === undefined) return fail("READ_FAILED");
      const fields = record(JSON.parse(response.text)), value = nonempty(fields.access_token), lifetime = fields.expires_in;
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
  async function waitForAccess(budget?: Deadline): Promise<Token> {
    if (!budget) return accessToken();
    budget.check();
    // A search can abandon its wait without aborting the Service's shared exchange.
    const expired = Promise.withResolvers<never>();
    const abort = () => expired.reject(new GmailError("READ_FAILED"));
    budget.signal.addEventListener("abort", abort, { once: true });
    try {
      const fresh = await Promise.race([accessToken(), expired.promise]);
      budget.check();
      return fresh;
    } finally { budget.signal.removeEventListener("abort", abort); }
  }
  async function get(url: URL, backoff: RetryBudget, budget?: Deadline): Promise<unknown> {
    let refreshed = false, retries = 0;
    for (;;) {
      const access = await waitForAccess(budget);
      const response = await send(url, { method: "GET", headers: { Authorization: `Bearer ${access.value}` } }, budget);
      if (response.text !== undefined) {
        // A broken stream is a read failure; a complete non-JSON result is an invalid response.
        try { return JSON.parse(response.text) as unknown; } catch { return fail("INVALID_RESPONSE"); }
      }
      if (response.status === 401) {
        // A late 401 must not invalidate a fresher token obtained by another read.
        if (token === access) token = undefined;
        if (refreshed) return fail("READ_FAILED");
        refreshed = true;
      } else {
        if (response.retryAfterMs === undefined || retries >= maxTransientRetries) return fail("READ_FAILED");
        await backoff(retries++, response.retryAfterMs, budget);
      }
    }
  }
  function getThread(id: string, backoff: RetryBudget, fields?: string, budget?: Deadline) {
    // WHATWG URLs normalize dot segments even when percent-encoded.
    if (id === "." || id === "..") fail("INVALID_REQUEST");
    const url = new URL(`${threadsUrl}/${encodeURIComponent(id)}`);
    url.searchParams.set("format", "full");
    if (fields) url.searchParams.set("fields", fields);
    return get(url, backoff, budget);
  }
  return {
    async searchPage(query, cursor, budget, backoff) {
      const url = new URL(threadsUrl);
      url.searchParams.set("q", query);
      url.searchParams.set("maxResults", "50");
      if (cursor !== undefined) url.searchParams.set("pageToken", cursor);
      const source = record(await get(url, backoff, budget));
      const ids = list(source.threads === undefined ? [] : source.threads).map(value => {
        const id = nonempty(record(value).id);
        if (id === "." || id === "..") fail("INVALID_RESPONSE");
        return id;
      });
      const threads: unknown[] = [];
      for (const id of ids) {
        const detail = record(await getThread(id, backoff, summaryFields, budget));
        if (detail.id !== id) fail("INVALID_RESPONSE");
        threads.push(detail);
      }
      return { threads, nextPageToken: source.nextPageToken };
    },
    getThread: id => getThread(id, createRetryBudget()),
  };
}
