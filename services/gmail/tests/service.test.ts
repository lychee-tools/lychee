import assert from "node:assert/strict";
import test from "node:test";
import { createGmailService } from "@lychee-tools/service-gmail";
import { credentials } from "./fixtures.ts";
import { installFetch } from "./fetch-fixture.ts";

test("Gmail Service synchronously captures closed credential data without IO and creates independent clients", async () => {
  const fetch = installFetch(() => assert.fail("construction must not fetch"));
  let traps = 0;
  const accessor = { get refreshToken() { traps++; return "private"; }, clientId: "id", clientSecret: "secret" };
  const proxy = new Proxy(credentials, { ownKeys() { traps++; return []; } });
  for (const options of [undefined, "", { credentials: "" }, { credentials: { ...credentials, clientId: " " } },
    { credentials: { ...credentials, clientSecret: "bad\ud800" } }, { credentials, account: "fake" },
    { credentials, fetch }, { credentials, getAccessToken: () => {} }, { credentials: accessor }, { credentials: proxy }]) {
    assert.throws(() => createGmailService(options as never));
  }
  assert.equal(traps, 0);
  assert.throws(() => Reflect.apply(createGmailService, undefined, [{ credentials }, {}]));
  let audits = 0;
  const definition = createGmailService({ credentials });
  assert.ok(Object.isFrozen(definition));
  await assert.rejects(definition.createClient({} as never), TypeError);
  const audit = async () => { audits++; }, first = await definition.createClient(audit), second = await definition.createClient(audit);
  assert.notEqual(first, second); assert.equal(audits, 0); await first[Symbol.asyncDispose]();
  await assert.rejects(first.search({ query: "synthetic" }), { code: "CONTEXT_CLOSED" });
  await second[Symbol.asyncDispose](); assert.equal(audits, 0);
  assert.equal(fetch.mock.callCount(), 0);
});
