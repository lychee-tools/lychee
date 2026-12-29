import assert from "node:assert/strict";
import { event, number, payload as auditPayload } from "../fixtures/audit-events.ts";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import { testGuardMs } from "../hang-guard.ts";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { Type } from "typebox";
import type { AuditCallback, JsonSchemaObject, Operation } from "@lychee-tools/contract";
import { jsonObject } from "../record-view.ts";
import { answer, conversationFixture, conversationRows, isToolResult, modelFixture, noArguments, send, snapshot, stop, until } from "./fixtures.ts";

async function run(t: TestContext, lookup: (input: { n: number | string }) => unknown, js: string,
  inputSchema: JsonSchemaObject = noArguments, outputSchema: JsonSchemaObject = {}, another: Record<string, Operation> = {}) {
  const model = modelFixture(t);
  const data = { description: "Synthetic data", audits: {}, operations: { lookup: { description: "Read synthetic data", kind: "read" as const, inputSchema, outputSchema }, ...another },
    async clientFactory() { return { lookup, other: lookup, async [Symbol.asyncDispose]() {} }; } };
  const f = await conversationFixture(t, { ledgerFile: undefined, configureServices: () => ({ data }) });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [{ type: "tool.request", callId: "query", data: {
    name: "run_code", arguments: { title: "Synthetic read", code: js },
  } }] } : answer();
  const { runId } = await send(f.runner, { text: "Run the synthetic read" });
  const view = await until(f.runner, runId, v => v.status === "idle");
  const response = view.messages.find(isToolResult); assert(response);
  return { response, rows: await conversationRows(f.recordDirectory, runId) };
}

test("Runner-owned CodeMode repeated failures are uncached and raw envelope-shaped result is ordinary JSON", async t => {
  let calls = 0;
  const raw = { status: "failed", result: { code: "BUSINESS_DATA" } };
  const { response } = await run(t, async () => { if (++calls < 3) throw new Error("Synthetic dependency failure"); return raw; },
    "const errors=[]; for (let i=0;i<2;i++) {try { await data.lookup({}); } catch (e) { errors.push(e.message); }} return [errors,await data.lookup({})];");
  assert.equal(calls, 3); assert.equal(response.status, "completed");
  const value = jsonObject(structuredClone(response.result)).value;
  assert(Array.isArray(value)); const [errors, result] = value;
  assert.ok(Array.isArray(errors) && errors.length === 2 && errors.every(s => typeof s === "string" && s.includes("Synthetic dependency failure")));
  assert.deepEqual(result, raw);
});

test("Runner-owned CodeMode captures original argument fingerprint before client mutation and preserves method-local refs", async t => {
  const schema = (type: "integer" | "string") => ({ type: "object", properties: { n: { $ref: "#/$defs/local" } }, required: ["n"], additionalProperties: false, $defs: { local: { type } } } as const);
  const { response, rows } = await run(t, async value => {
    const result = structuredClone(value); value.n = 99; return result;
  }, "return [await data.lookup({n:2}), await data.other({n:'text'})];", schema("integer"), schema("integer"), {
    other: { description: "Read other", kind: "read", inputSchema: schema("string"), outputSchema: schema("string") },
  });
  assert.equal(response.status, "completed"); assert.deepEqual(jsonObject(structuredClone(response.result)).value, [{ n: 2 }, { n: "text" }]);
  const starts = rows.filter(r => r.type === "tool.log" && r.level === "info" && r.event === "Code nested call started.");
  assert.deepEqual(starts.map(r => r.type === "tool.log" ? jsonObject(r.payload).argumentSha256 : undefined), ['{"n":2}', '{"n":"text"}'].map(s => createHash("sha256").update(s).digest("hex")));
});

test("Runner CodeMode checks exact UTF-8/escaping limit; failed output counts and images are rejected", async t => {
  const { response } = await run(t, async () => null,
    "text('x'.repeat(66000)); throw new Error('test');");
  assert.equal(response.status, "failed"); assert.equal(jsonObject(response.result).code, "OUTPUT_TOO_LARGE");
  const { response: small } = await run(t, async () => null, "return '\\\\'.repeat(32000);");
  assert.equal(small.status, "completed"); assert.equal(String(jsonObject(small.result).value).length, 32_000);
  const length = 65_536 - Buffer.byteLength(JSON.stringify({ value: "", output: [] }));
  const { response: exact } = await run(t, async () => null, `return 'x'.repeat(${length});`);
  assert.equal(exact.status, "completed");
  assert.equal(Buffer.byteLength(JSON.stringify(exact.result)), 65_536);
  const { response: over } = await run(t, async () => null, `return 'x'.repeat(${length + 1});`);
  assert.equal(jsonObject(over.result).code, "OUTPUT_TOO_LARGE");
  const { response: image } = await run(t, async () => null, "image('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9AAAAABJRU5ErkJggg==');");
  assert.equal(jsonObject(image.result).code, "IMAGES_UNSUPPORTED");
});

test("Runner CodeMode keeps bounded generated-code frames only", async t => {
  const { response } = await run(t, async () => null, "function broken() {\nthrow new Error('synthetic JS failure');\n}\nbroken();");
  assert.equal(response.status, "failed"); assert.match(String(jsonObject(response.result).message), /synthetic JS failure/);
  assert.match(String(jsonObject(response.result).stack), /codemode\.js:2/);
  assert.ok(String(jsonObject(response.result).stack).length <= 2048); assert.doesNotMatch(String(jsonObject(response.result).stack), /node_modules/);
});

test("Runner-owned zero-field operation requires {} and repeated reads are independent", async t => {
  const shared = { n: 1 };
  let calls = 0;
  const { response } = await run(t, async () => { calls++; return shared; }, `
    const errors = [];
    for (const invoke of [()=>data.lookup(), ()=>data.lookup(undefined), ()=>data.lookup(1), ()=>data.lookup([]), ()=>data.lookup({extra:true})]) {
      try { await invoke(); } catch { errors.push(true); }
    }
    const first = await data.lookup({}); first.n = 99;
    const second = await data.lookup({});
    return [errors.length, first.n, second.n];`);
  assert.deepEqual(jsonObject(structuredClone(response.result)).value, [5,99,1]);
  assert.equal(calls, 2);
  assert.deepEqual(shared, { n: 1 });
});


test("Runner-owned read captures at native Promise settlement before forwarding", async t => {
  const { response } = await run(t, async () => {
    const result = { n: 1 };
    queueMicrotask(() => queueMicrotask(() => { result.n = 99; }));
    return result;
  }, "return await data.lookup({});", noArguments, Type.Object({ n: Type.Number() }));
  assert.equal(response.status, "completed");
  assert.deepEqual(jsonObject(structuredClone(response.result)).value, { n: 1 });
});

test("Runner-owned synchronous reads reject then getters and Proxies with zero traps", async t => {
  let accessed = 0, calls = 0;
  const trap = () => { accessed++; throw Error("Synthetic trap"); };
  const returned = [Object.defineProperty({}, "then", { enumerable: true, get() {
    accessed++;
    return (resolve: (n: number) => void) => resolve(7);
  } }), new Proxy({}, { ownKeys: trap, get: trap })];
  const { response } = await run(t, () => returned[calls++], `const errors = [];
    for (let i = 0; i < 2; i++) try { await data.lookup({}); } catch (e) { errors.push(e.message); }
    return errors;`, noArguments, Type.Number());
  const errors = jsonObject(response.result).value;
  assert.equal(calls, 2); assert.equal(accessed, 0);
  assert(Array.isArray(errors) && errors.length === 2 && errors.every(err => typeof err === "string" && /invalid result/.test(err)));
});

for (const mode of ["stop", "early return"] as const) test(`Runner-owned CodeMode ${mode} drains unawaited admitted callbacks and their durable response audits`, { timeout: testGuardMs }, async t => {
  const model = modelFixture(t), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const guestFinished = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  if (mode === "early return") {
    const execute = CodemodeSandbox.prototype.execute;
    t.mock.method(CodemodeSandbox.prototype, "execute", async function (this: CodemodeSandbox, ...args: Parameters<typeof execute>) {
      const result = await Reflect.apply(execute, this, args);
      if (result.ok && result.value === 7) guestFinished.resolve();
      return result;
    });
  }
  const read = { description: "Synthetic read", kind: "read" as const, inputSchema: noArguments, outputSchema: { type: "integer" } } as const;
  const data = { description: "Synthetic data", audits: {
    "fixture.request": event("Started lookup.", auditPayload({ id: number }, ["id"])),
    "fixture.response": event("Finished lookup.", auditPayload({ id: number }, ["id"])),
  }, operations: { lookup: read, ready: read }, async clientFactory(audit: AuditCallback) {
    return { async lookup() {
      await audit({ event: "fixture.request", payload: { id: 1 } }); entered.resolve();
      await release.promise; await audit({ event: "fixture.response", payload: { id: 1 } }); return 3;
    }, async ready() { await entered.promise; return 0; }, async [Symbol.asyncDispose]() {} };
  } };
  const f = await conversationFixture(t, { ledgerFile: undefined, configureServices: () => ({ data }) });
  model.reply = () => model.calls.length === 1 ? { status: "completed", output: [{ type: "tool.request", callId: "query", data: {
    name: "run_code", arguments: { title: "Synthetic read", code: mode === "stop"
      ? "const pending = data.lookup({}); await data.ready({}); return await pending;"
      : "void data.lookup({}); await data.ready({}); return 7;" },
  } }] } : answer();
  const { runId } = await send(f.runner, { text: "Run the synthetic read" });
  await entered.promise;
  if (mode === "stop") {
    await stop(f.runner, { runId });
    assert.equal((await snapshot(f.runner, runId)).status, "stopping");
  } else {
    // Observe the real SDK's return, not just a host callback that precedes it.
    await guestFinished.promise;
  }
  assert.equal((await conversationRows(f.recordDirectory, runId)).some(r => r.type === "tool.response" || r.type === "turn.end"), false);
  release.resolve();
  const view = await until(f.runner, runId, v => v.status === "idle");
  const rows = await conversationRows(f.recordDirectory, runId);
  const response = rows.find(r => r.type === "service.audit" && r.event === "fixture.response");
  const toolResponse = rows.find(r => r.type === "tool.response"), end = rows.at(-1);
  assert(response && toolResponse && end?.type === "turn.end");
  assert(response.sequence < toolResponse.sequence && toolResponse.sequence < end.sequence);
  if (mode === "stop") {
    assert.equal(end.status, "stopped");
    assert.equal(model.calls.length, 1);
  } else {
    const result = view.messages.find(isToolResult);
    assert.equal(result?.status, "completed");
    assert.deepEqual(structuredClone(result.result), { value: 7, output: [] });
    assert.equal(end.status, "completed");
  }
});

test("CodeMode writes tool.log with exact event, level and the executing outer callId", async t => {
  const { rows } = await run(t, async () => 1, "await data.lookup({}); throw new Error('synthetic JS failure');");
  const logs = rows.flatMap(r => r.type === "tool.log" ? [r] : []);
  assert.deepEqual(logs.map(r => [r.level, r.event, r.callId]), [["info", "Code nested call started.", "query"],
    ["info", "Code nested call finished.", "query"], ["error", "Code sandbox failed.", "query"]]);
  assert(!rows.some(r => r.type === "runner.log"));
  t.mock.method(CodemodeSandbox.prototype, "execute", async () => { throw new TypeError("synthetic dependency"); });
  const dependency = await run(t, async () => 1, "return 1;");
  assert.deepEqual(dependency.rows.flatMap(r => r.type === "tool.log" ? [[r.level, r.event, r.callId]] : []), [["error", "Code sandbox dependency failed.", "query"]]);
});
