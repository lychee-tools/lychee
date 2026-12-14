/** Generic union diagnostics prefer matching const branches, without business names or extra validation. */
import assert from "node:assert/strict";
import test from "node:test";
import { compileToolSchema } from "../../conversation/tools.ts";
const scalar = (type: "string" | "number") => ({ type });
const schema: import("json-schema").JSONSchema7 = { type: "object", properties: { entries: { type: "array", items: { anyOf: [
  { type: "object", properties: { kind: { type: "string", const: "alpha" }, label: scalar("string") }, required: ["kind", "label"], additionalProperties: false },
  { type: "object", properties: { kind: { type: "string", const: "beta" }, quantity: scalar("number") }, required: ["kind", "quantity"], additionalProperties: false },
] } } }, required: ["entries"], additionalProperties: false };
test("matching union branch reports the actual field, not a missing field from an unrelated variant", () => {
  const source = JSON.stringify(schema), validate = compileToolSchema(schema);
  assert(validate({ entries: [{ kind: "beta", quantity: 3 }] }));
  assert.match(validate.issue({ entries: [{ kind: "beta", quantity: "bad" }] })!, /\/entries\/0\/quantity: must be number/);
  assert.match(validate.issue({ entries: [{ kind: "beta" }] })!, /required property 'quantity'/);
  assert.match(validate.issue({ entries: [{ kind: "alpha", label: 7 }] })!, /\/entries\/0\/label: must be string/);
  assert.equal(validate.issue({ entries: [] }), undefined);
  assert.equal(JSON.stringify(schema), source);
});
test("an unknown discriminator and malformed root still fail with a bounded generic reason", () => {
  const validate = compileToolSchema(schema);
  for (const value of [{ entries: [{ kind: "unknown" }] }, { entries: null }, null, {}]) {
    assert.equal(validate(value), false); const issue = validate.issue(value)!;
    assert.match(issue, /^Invalid tool arguments at /); assert(issue.length <= 1024);
  }
});
