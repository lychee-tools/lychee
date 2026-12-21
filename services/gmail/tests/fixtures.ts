import assert from "node:assert/strict";
import { GmailError, type GmailErrorCode } from "@lychee-tools/service-gmail";

type FixtureMail = {
  searchThreads(account: string, query: string, pageSize: number, cursor?: string): Promise<unknown>;
  getThread(account: string, id: string, download: false): Promise<unknown>;
};

export const credentials = Object.freeze({ clientId: "fake-client", clientSecret: "fake-secret", refreshToken: "fake-refresh" });

export const account = "fixture@example.test";
export const b64 = (value: string) => Buffer.from(value).toString("base64url");
export const part = (mimeType = "text/plain", value = "Full fixture body") => ({ mimeType, body: { data: b64(value), size: Buffer.byteLength(value) } });
export const message = (payload: unknown = part(), id = "m1", threadId = "t1") => ({ id, threadId, payload });
export const thread = (messages: unknown[] = [message()], id = "t1") => ({ id, messages });
export const summary = (id = "t1", count = 1) => ({ id, messages: Array.from({ length: count }, (_, i) => ({
  id: `m${i}`, threadId: id, snippet: `Snippet ${i}`,
  payload: { headers: [{ name: "Subject", value: `Subject ${i}` }, { name: "Date", value: `date-${i}` }] },
})) });
export const service = (overrides: Partial<FixtureMail> = {}): FixtureMail => ({
  searchThreads: async () => ({ threads: [summary()] }),
  getThread: async () => thread(),
  ...overrides,
});
export function code(expected: GmailErrorCode) {
  return (error: unknown) => {
    assert.ok(error instanceof GmailError);
    assert.equal(error.code, expected);
    assert.equal(error.name, "GmailError");
    assert.deepEqual(Object.keys(error).sort(), ["code", "name"]);
    assert.equal("cause" in error, false);
    assert.doesNotMatch(error.stack ?? "", /fake-secret|PRIVATE-DIAGNOSTIC/);
    return true;
  };
}
