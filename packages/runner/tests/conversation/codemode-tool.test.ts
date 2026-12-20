import { captureOperationRegistry } from "../../conversation/operations.ts";
import { renderCodeDeclarations } from "../../conversation/codemode/tool.ts";
import { capturedFixtureTools, sandboxTool } from "./operation-fixtures.ts";
import { documentation } from "../fixtures/operation-docs.ts";
/** CodeMode capture for real host declarations, without binding or executing a client. */
import assert from "node:assert/strict";
import test from "node:test";
import { fixtureStorage } from "./fixtures.ts";
import { createLedgerService } from "../fixtures/ledger.ts";
import { captureTools } from "../../conversation/tools.ts";
import { projectChatOutput } from "../../conversation/chat-projection.ts";

const storage = fixtureStorage("/private/synthetic.yaml"), ledger = createLedgerService();
const services = { storage, ledger };
const storageDocs = { description: storage.description, methods: documentation(storage.operations) };
test("eager SDK renderer lists only registered read declarations", () => {
  const rendered = renderCodeDeclarations(captureOperationRegistry(services).operationSources);
  assert.match(rendered, /declare const storage/);
  assert.match(rendered, /declare const ledger/);
  assert.doesNotMatch(rendered, /applyChanges/);
});

test("native function call preserves Unicode title and code; a titleless proposal is recorded but not admitted", () => {
  const declaration = sandboxTool();
  const { tools } = captureTools([declaration]);
  const args = { title: "  Review\nraw records 😀e\u0301  ", code: "const text = `<script>literal</script>`;\nreturn text;" };
  const batch = projectChatOutput([
    { type: "function_call", id: "fc_old", call_id: "old", name: declaration.name, arguments: '{"code":"return null;"}' },
    { type: "function_call", id: "fc_new", call_id: "new", name: declaration.name, arguments: JSON.stringify(args) },
  ], tools);
  assert.equal(batch.admissions.get("old")?.status,"invalid");
  assert.equal(batch.admissions.get("new")?.status,"valid");
  assert.deepEqual(structuredClone(batch.rows[1]),{type:"tool.request",callId:"new",itemId:"fc_new",name:declaration.name,kind:"read",arguments:args});
  assert.equal(batch.rows.length,3);
  assert(batch.rows[2].type==="tool.response"&&batch.rows[2].callId==="old"&&batch.rows[2].status==="failed");
});

test("library method metadata supplies the native business declaration without leaking execution policy", () => {
  const method = storageDocs.methods.find(value => value.name === "applyChanges")!;
  assert.equal(method.kind, "write");
  const { description, parameters } = method;
  const { declarations: allDeclarations, tools: allTools } = capturedFixtureTools({ storage: fixtureStorage("/private/synthetic.yaml") });
  const name = "storage_applyChanges", declarations = allDeclarations.filter(tool => tool.name === name), tools = allTools.filter(tool => tool.name === name);
  assert.deepEqual(structuredClone(declarations), [{ type: "function", name, description: declarations[0].description, parameters }]);
  assert.ok(declarations[0].description?.startsWith(description));
  assert.equal(declarations[0].parameters, tools[0].parameters);
  for (const field of ["kind", "resultSchema", "bind", "execute", "methods"]) assert.equal(Object.hasOwn(declarations[0], field), false);
});
