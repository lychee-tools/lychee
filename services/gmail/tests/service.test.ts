import assert from "node:assert/strict";
import test from "node:test";
import { createAuditScope, createClient } from "@lychee-tools/contract";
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
  await assert.rejects(definition.clientFactory({} as never), TypeError);
  await assert.rejects(definition.clientFactory((async () => {}) as never), TypeError);
  await using scope = createAuditScope({ async record() { audits++; } });
  const audit = scope.createAudit("raw");
  const proxiedAudit = new Proxy(audit, { get() { traps++; throw new Error("unexpected trap"); } });
  await assert.rejects(definition.clientFactory(proxiedAudit), TypeError);
  assert.equal(traps, 0);
  assert.deepEqual(Object.keys(await definition.clientFactory(audit)), ["search", "thread"]);
  await using first = await createClient({ service: definition, scope, source: "first" });
  await using second = await createClient({ service: definition, scope, source: "second" });
  assert.notEqual(first, second); assert.equal(audits, 0); await first[Symbol.asyncDispose]();
  await assert.rejects(first.search({ query: "synthetic" }), { message: "Service client is closed." });
  assert.equal(scope.active, true); assert.equal(audits, 0);
  assert.equal(fetch.mock.callCount(), 0);
});
